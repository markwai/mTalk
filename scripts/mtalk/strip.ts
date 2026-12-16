#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone fork maintenance command runs before an Effect runtime exists and reports its filesystem actions directly.
/**
 * Idempotent mechanical fork stripper (`scripts/mtalk/strip.ts`).
 * Safe to re-run after merging `upstream/main`: removes stripped directories,
 * upstream CI workflows, forbidden dependencies in manifests/catalog, and remote task cache.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");

const STRIP_PATHS = [
  ".github/scripts/asc-next-build-number.mjs",
  ".github/scripts/asc-next-build-number.test.mjs",
  ".github/scripts/check-nightly-release.cjs",
  ".github/scripts/check-nightly-release.test.cjs",
  ".github/scripts/thread-transfer-report.cjs",
  ".github/scripts/thread-transfer-report.test.cjs",
  ".github/scripts/relay-state-output.test.cjs",
  ".github/scripts/vercel-deployment-output.test.cjs",
  ".github/scripts/workflow-credentials.test.cjs",

  "infra/relay",
  "infra/task-cache",
  "apps/marketing",
  "apps/mobile-nitro",
  ".task-cache.json",
  "apps/desktop/src/app/DesktopClerk.test.ts",
  "apps/web/src/cloud/managedAuth.test.ts",
  "apps/web/src/components/clerk",
] as const;

const ALLOWED_WORKFLOWS = new Set(["mtalk-ci.yml"]);

const FORBIDDEN_DEP_PATTERNS: ReadonlyArray<RegExp> = [
  /^@clerk\//,
  /^posthog/,
  /^electron-updater$/,
  /^expo-updates$/,
  /^expo-observe$/,
  /^@alchemy\.run\//,
];

function isForbiddenDep(name: string): boolean {
  return FORBIDDEN_DEP_PATTERNS.some((re) => re.test(name));
}

export function runStrip(rootDir: string = REPO_ROOT): ReadonlyArray<string> {
  const actions: string[] = [];

  for (const rel of STRIP_PATHS) {
    const full = NodePath.join(rootDir, rel);
    if (NodeFS.existsSync(full)) {
      NodeFS.rmSync(full, { recursive: true, force: true });
      actions.push(`removed ${rel}`);
    }
  }

  // Remove empty infra/ directory if nothing remains inside.
  const infraDir = NodePath.join(rootDir, "infra");
  if (NodeFS.existsSync(infraDir) && NodeFS.readdirSync(infraDir).length === 0) {
    NodeFS.rmdirSync(infraDir);
    actions.push("removed empty infra/");
  }

  // Remove non-allowlisted upstream GitHub workflows.
  const workflowDir = NodePath.join(rootDir, ".github/workflows");
  if (NodeFS.existsSync(workflowDir)) {
    for (const entry of NodeFS.readdirSync(workflowDir)) {
      if (!ALLOWED_WORKFLOWS.has(entry)) {
        NodeFS.rmSync(NodePath.join(workflowDir, entry), { force: true });
        actions.push(`removed .github/workflows/${entry}`);
      }
    }
  }

  // Strip forbidden deps from pnpm-workspace.yaml (and remove apps/marketing, apps/mobile-nitro or infra/* workspace globs).
  const workspacePath = NodePath.join(rootDir, "pnpm-workspace.yaml");
  if (NodeFS.existsSync(workspacePath)) {
    const original = NodeFS.readFileSync(workspacePath, "utf8");
    const filtered = original
      .split("\n")
      .filter((line) => {
        if (/^\s*-\s*["']?(?:infra\/|apps\/marketing|apps\/mobile-nitro)/.test(line)) return false;
        const m = /^\s*["']?([@a-zA-Z0-9._/-]+)["']?\s*:/.exec(line);
        if (m?.[1] && isForbiddenDep(m[1])) return false;
        return true;
      })
      .join("\n");
    if (filtered !== original) {
      NodeFS.writeFileSync(workspacePath, filtered, "utf8");
      actions.push("cleaned pnpm-workspace.yaml");
    }
  }

  // Strip forbidden deps from all package.json manifests under root, apps/*, packages/*.
  const manifestPaths: string[] = [NodePath.join(rootDir, "package.json")];
  for (const group of ["apps", "packages"]) {
    const dir = NodePath.join(rootDir, group);
    if (!NodeFS.existsSync(dir)) continue;
    for (const child of NodeFS.readdirSync(dir)) {
      const pkg = NodePath.join(dir, child, "package.json");
      if (NodeFS.existsSync(pkg)) manifestPaths.push(pkg);
    }
  }

  for (const pkgPath of manifestPaths) {
    const raw = NodeFS.readFileSync(pkgPath, "utf8");
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    let changed = false;
    for (const section of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ]) {
      const deps = parsed[section];
      if (!deps || typeof deps !== "object") continue;
      for (const depName of Object.keys(deps as Record<string, unknown>)) {
        if (isForbiddenDep(depName)) {
          delete (deps as Record<string, unknown>)[depName];
          changed = true;
        }
      }
    }
    if (changed) {
      NodeFS.writeFileSync(pkgPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
      actions.push(`stripped forbidden deps in ${NodePath.relative(rootDir, pkgPath)}`);
    }
  }

  return actions;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const actions = runStrip(REPO_ROOT);
  if (actions.length === 0) {
    console.log("strip: nothing to change.");
  } else {
    console.log(`strip: applied ${actions.length} change(s):`);
    for (const a of actions) console.log(`  - ${a}`);
  }
}
