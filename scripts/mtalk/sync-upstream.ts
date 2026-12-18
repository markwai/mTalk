#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- This standalone repository command must run with Node before workspace dependencies are installed.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import { checkInvariants } from "./invariants.ts";
import { runStrip } from "./strip.ts";
import { applyBrandToText, isBrandOnlyChange, isBrandPath } from "./brand.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");

const MECHANICAL_DELETE_PREFIXES = [
  "apps/marketing/",
  "apps/mobile-nitro/",
  "infra/relay/",
  "infra/task-cache/",
  ".github/workflows/",
  ".task-cache.json",
  "apps/desktop/src/app/DesktopClerk.test.ts",
  "apps/web/src/cloud/managedAuth.test.ts",
  "apps/web/src/components/clerk/",
] as const;

const INVARIANT_SURFACE_RE =
  /(?:package\.json|pnpm-workspace\.yaml|AnalyticsService|Identify\.ts|DesktopUpdate|ElectronUpdater|app-updates|relayTracing|publicConfig|app\.config\.ts|DesktopApp\.ts|apps\/server\/src\/config\.ts)/;

// Large upstream commits list thousands of paths, beyond Node's 1 MB default.
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

function git(args: ReadonlyArray<string>, cwd = REPO_ROOT): string {
  return NodeChildProcess.execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: GIT_MAX_BUFFER,
  }).trim();
}

/** Read file contents without normalizing whitespace. Git conflict stages can contain a BOM,
 * leading indentation, or a significant final newline that must survive brand-only resolution. */
function gitRaw(args: ReadonlyArray<string>, cwd = REPO_ROOT): string {
  return NodeChildProcess.execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: GIT_MAX_BUFFER,
  });
}

function gitRun(args: ReadonlyArray<string>, cwd = REPO_ROOT) {
  return NodeChildProcess.spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: GIT_MAX_BUFFER,
  });
}

function readSkipShas(
  rootDir: string,
): ReadonlyArray<{ readonly sha: string; readonly reason: string }> {
  const skipFile = NodePath.join(rootDir, "mtalk/upstream-skips.txt");
  if (!NodeFS.existsSync(skipFile)) return [];
  const entries: Array<{ readonly sha: string; readonly reason: string }> = [];
  for (const raw of NodeFS.readFileSync(skipFile, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [shaPart, ...reasonParts] = line.split("#");
    const sha = shaPart?.trim();
    if (sha && /^[0-9a-f]{7,40}$/i.test(sha)) {
      entries.push({ sha, reason: reasonParts.join("#").trim() || "opted out" });
    }
  }
  return entries;
}

function isMechanicalDeletePath(filePath: string): boolean {
  if (filePath === ".github/workflows/mtalk-ci.yml") return false;
  return MECHANICAL_DELETE_PREFIXES.some((prefix) =>
    prefix.endsWith("/") ? filePath.startsWith(prefix) : filePath === prefix,
  );
}

function classifyIncomingCommits(baseRef: string, headRef: string) {
  const log = git(["log", "--format=%H\t%s", `${baseRef}..${headRef}`]);
  if (!log) return { total: 0, invariantHits: [], forkHits: [], autoAccepted: [] };

  const forkModifiedFiles = new Set(
    git(["diff", "--name-only", `${git(["merge-base", baseRef, headRef])}..${baseRef}`])
      .split("\n")
      .filter(Boolean),
  );

  const invariantHits: Array<{ sha: string; subject: string; files: string[] }> = [];
  const forkHits: Array<{ sha: string; subject: string; files: string[] }> = [];
  const autoAccepted: Array<{ sha: string; subject: string }> = [];

  for (const row of log.split("\n").filter(Boolean)) {
    const [sha, ...subjectParts] = row.split("\t");
    const subject = subjectParts.join("\t");
    if (!sha) continue;
    const files = git(["diff-tree", "--no-commit-id", "--name-only", "-r", sha])
      .split("\n")
      .filter(Boolean);
    const inv = files.filter((f) => INVARIANT_SURFACE_RE.test(f));
    const fk = files.filter((f) => forkModifiedFiles.has(f) && !isMechanicalDeletePath(f));
    if (inv.length > 0) {
      invariantHits.push({ sha: sha.slice(0, 10), subject, files: inv });
    } else if (fk.length > 0) {
      forkHits.push({ sha: sha.slice(0, 10), subject, files: fk });
    } else {
      autoAccepted.push({ sha: sha.slice(0, 10), subject });
    }
  }

  return {
    total: invariantHits.length + forkHits.length + autoAccepted.length,
    invariantHits,
    forkHits,
    autoAccepted,
  };
}

function appendHumanDecisions(
  rootDir: string,
  dateStr: string,
  items: ReadonlyArray<{ readonly id: string; readonly summary: string }>,
) {
  if (items.length === 0) return;
  const docPath = NodePath.join(rootDir, "mtalk/HUMAN-DECISIONS.md");
  const existing = NodeFS.existsSync(docPath) ? NodeFS.readFileSync(docPath, "utf8") : "";
  const fresh = items.filter((item) => !existing.includes(item.id));
  if (fresh.length === 0) return;

  const block = fresh
    .map((item) => `- [ ] \`${item.id}\` (${dateStr}): ${item.summary}`)
    .join("\n");
  // New items are open: they always go above the Resolved heading.
  const updated = existing.replace("## Resolved Decisions", `${block}\n\n## Resolved Decisions`);
  NodeFS.writeFileSync(docPath, updated, "utf8");
}

function main() {
  const { values } = NodeUtil.parseArgs({
    options: {
      "dry-run": { type: "boolean" },
      "in-place": { type: "boolean" },
      "no-fetch": { type: "boolean" },
      "upstream-sha": { type: "string" },
    },
  });
  // oxlint-disable-next-line effecttsgo/global-date -- Branch names use the UTC date when the standalone sync command starts.
  const dateStr = new Date().toISOString().slice(0, 10);

  if (!values["no-fetch"]) {
    console.log("==> Fetching upstream/main...");
    git(["fetch", "upstream", "main"]);
  }

  const beforeHead = git(["rev-parse", "HEAD"]);
  const upstreamTip = git(["rev-parse", "upstream/main"]);
  const upstreamHead = values["upstream-sha"] ?? upstreamTip;
  if (
    !/^[0-9a-f]{40}$/.test(upstreamHead) ||
    gitRun(["merge-base", "--is-ancestor", upstreamHead, upstreamTip]).status !== 0
  ) {
    console.error("Expected a full commit SHA from the history of upstream/main.");
    process.exit(1);
  }
  const triage = classifyIncomingCommits(beforeHead, upstreamHead);

  console.log(
    `==> Incoming upstream commits: ${triage.total} (${triage.autoAccepted.length} auto-accepted, ${triage.forkHits.length} touch fork files, ${triage.invariantHits.length} touch invariant surfaces)`,
  );

  if (triage.total === 0) {
    console.log(`Already up to date through ${upstreamHead.slice(0, 10)}.`);
    process.exit(0);
  }

  if (values["dry-run"]) {
    console.log("Dry run — no merge performed.");
    for (const h of triage.invariantHits.slice(0, 20)) {
      console.log(`  [invariant] ${h.sha} ${h.subject} (${h.files.join(", ")})`);
    }
    for (const h of triage.forkHits.slice(0, 20)) {
      console.log(`  [fork-file] ${h.sha} ${h.subject} (${h.files.join(", ")})`);
    }
    process.exit(0);
  }

  if (
    git(["status", "--porcelain"]) !== "" ||
    gitRun(["rev-parse", "--verify", "-q", "MERGE_HEAD"]).status === 0
  ) {
    console.error(
      "The checkout has local changes or an unfinished merge. Sync from a clean checkout.",
    );
    process.exit(1);
  }

  if (!values["in-place"]) {
    const suffix = values["upstream-sha"] ? `-${upstreamHead.slice(0, 10)}` : "";
    const branch = `sync/upstream-${dateStr}${suffix}`;
    console.log(`==> Creating branch ${branch}...`);
    const checkout = gitRun(["checkout", "-b", branch]);
    if (checkout.status !== 0) {
      console.error(checkout.error?.message ?? checkout.stderr);
      process.exit(1);
    }
  }

  console.log(`==> Merging upstream/main (${upstreamHead.slice(0, 10)})...`);
  // A week of upstream renames exceeds git's default rename limit; without it, renamed files merge as duplicates.
  const merge = gitRun([
    "-c",
    "merge.renameLimit=200000",
    "merge",
    "--no-commit",
    "--no-ff",
    upstreamHead,
  ]);

  // Auto-resolve mechanical deletions in stripped paths.
  const unmergedRaw = git(["diff", "--name-only", "--diff-filter=U"]);
  const unmerged = unmergedRaw ? unmergedRaw.split("\n").filter(Boolean) : [];
  if (merge.error !== undefined || (merge.status !== 0 && unmerged.length === 0)) {
    console.error(
      "Merge failed:",
      merge.error?.message ?? (merge.stderr || `signal ${merge.signal}`),
    );
    process.exit(1);
  }
  const remainingConflicts: string[] = [];
  const brandOnlyResolved: string[] = [];

  for (const file of unmerged) {
    const deleted = isMechanicalDeletePath(file) && gitRun(["rm", "-rf", "--", file]).status === 0;
    if (deleted) continue;
    if (isBrandPath(file)) {
      try {
        const base = gitRaw(["show", `:1:${file}`]);
        const fork = gitRaw(["show", `:2:${file}`]);
        const upstream = gitRaw(["show", `:3:${file}`]);
        if (isBrandOnlyChange(file, base, fork)) {
          NodeFS.writeFileSync(
            NodePath.join(REPO_ROOT, file),
            applyBrandToText(upstream, file),
            "utf8",
          );
          if (gitRun(["add", "--", file]).status === 0) {
            brandOnlyResolved.push(file);
            continue;
          }
        }
      } catch {
        // Binary files and deleted stages continue through normal conflict handling.
      }
    }
    remainingConflicts.push(file);
  }

  // Always run mechanical stripper to keep removed paths & forbidden deps clean.
  const stripActions = runStrip(REPO_ROOT);
  if (stripActions.length > 0) {
    console.log(`==> Strip applied ${stripActions.length} cleanup(s).`);
  }

  // Clean merges can still import newly added upstream product copy. Reapply the map to every
  // upstream-changed brand file after conflict handling and before invariant checks.
  const mergeBase = git(["merge-base", beforeHead, upstreamHead]);
  const incomingPaths = git(["diff", "--name-only", `${mergeBase}..${upstreamHead}`])
    .split("\n")
    .filter((file) => file && isBrandPath(file));
  const brandApplied: string[] = [];
  for (const file of incomingPaths) {
    if (gitRun(["diff", "--name-only", "--diff-filter=U", "--", file]).stdout?.trim()) continue;
    const fullPath = NodePath.join(REPO_ROOT, file);
    if (!NodeFS.existsSync(fullPath)) continue;
    const before = NodeFS.readFileSync(fullPath, "utf8");
    const after = applyBrandToText(before, file);
    if (before === after) continue;
    NodeFS.writeFileSync(fullPath, after, "utf8");
    // Stage clean-merge rebrands so the sync can finish as a clean commit.
    if (gitRun(["add", "--", file]).status !== 0) {
      console.error(`Could not stage clean-merge brand update: ${file}`);
      process.exit(1);
    }
    brandApplied.push(file);
  }

  // Write SYNC-REPORT.md (gitignored or review artifact in mtalk/SYNC-REPORT.md).
  const reportLines = [
    `# Upstream Sync Report (${dateStr})`,
    "",
    `- Base: \`${beforeHead.slice(0, 10)}\``,
    `- Upstream: \`${upstreamHead.slice(0, 10)}\``,
    `- Total incoming commits: **${triage.total}**`,
    `- Auto-accepted: **${triage.autoAccepted.length}**`,
    `- Touches fork-edited files: **${triage.forkHits.length}**`,
    `- Touches invariant surfaces: **${triage.invariantHits.length}**`,
    `- Remaining content conflicts: **${remainingConflicts.length}**`,
    `- Brand-only conflicts auto-resolved: **${brandOnlyResolved.length}**`,
    `- Cleanly merged files rebranded: **${brandApplied.length}**`,
    "",
  ];
  if (brandOnlyResolved.length > 0) {
    reportLines.push(
      "## Brand-Only Conflicts Auto-Resolved",
      "",
      ...brandOnlyResolved.map((f) => `- \`${f}\``),
      "",
    );
  }
  if (brandApplied.length > 0) {
    reportLines.push(
      "## Clean Merge Brand Reapplication",
      "",
      ...brandApplied.map((f) => `- \`${f}\``),
      "",
    );
  }
  if (remainingConflicts.length > 0) {
    reportLines.push("## Remaining Conflicts (resolve before committing)", "");
    for (const f of remainingConflicts) reportLines.push(`- \`${f}\``);
    reportLines.push("");
  }
  if (triage.invariantHits.length > 0) {
    reportLines.push("## Invariant-Surface Commits", "");
    for (const h of triage.invariantHits) {
      reportLines.push(`- \`${h.sha}\` ${h.subject} — \`${h.files.join("`, `")}\``);
    }
    reportLines.push("");
  }
  if (triage.forkHits.length > 0) {
    reportLines.push("## Fork-Touched Commits", "");
    for (const h of triage.forkHits.slice(0, 50)) {
      reportLines.push(`- \`${h.sha}\` ${h.subject} — \`${h.files.join("`, `")}\``);
    }
    reportLines.push("");
  }
  NodeFS.writeFileSync(
    NodePath.join(REPO_ROOT, "mtalk/SYNC-REPORT.md"),
    reportLines.join("\n"),
    "utf8",
  );

  if (remainingConflicts.length > 0) {
    appendHumanDecisions(
      REPO_ROOT,
      dateStr,
      remainingConflicts.map((file) => ({
        id: `conflict:${upstreamHead.slice(0, 10)}:${file}`,
        summary: `Resolve content conflict in \`${file}\` while preserving Velo fork invariants.`,
      })),
    );
    console.error(
      `==> ${remainingConflicts.length} content conflict(s) remain (all mechanical deletions resolved):`,
    );
    for (const f of remainingConflicts) console.error(`  - ${f}`);
    console.error("Resolve conflicts, run `vp run check:mtalk`, then commit the merge.");
    process.exit(2);
  }

  // Re-revert opted-out commits from mtalk/upstream-skips.txt after committing merge if requested.
  const skips = readSkipShas(REPO_ROOT);
  const violations = checkInvariants(REPO_ROOT);
  if (violations.length > 0) {
    console.error(`==> check:mtalk failed with ${violations.length} violation(s):`);
    for (const v of violations) console.error(`  [${v.rule}] ${v.file}: ${v.detail}`);
    process.exit(3);
  }

  console.log("==> Merge clean and check:mtalk PASSED!");
  if (skips.length > 0) {
    console.log(
      `==> Note: ${skips.length} commit(s) in mtalk/upstream-skips.txt to verify/revert after commit.`,
    );
  }
}

main();
