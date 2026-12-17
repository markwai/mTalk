#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- This standalone fork tool runs before the workspace runtime is available.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** The product-facing brand map. Keep identifiers and upstream-owned names out of this map. */
export const BRAND_MAP = {
  productName: "mTalk",
  upstreamDisplaySpellings: ["T3 Code", "T3-Code"],
  replacements: [
    { from: "T3-Code", to: "Velo" },
    { from: "T3 Code", to: "Velo" },
    { from: "mTalk", to: "Velo" },
  ],
  protectedPatterns: [
    /\bt3code-peer-link\b/gi,
    /~\/\.t3(?:\/[A-Za-z0-9._-]+)*/g,
    /\bmigrate:t3\b/gi,
    /\bT3CODE_[A-Z0-9_]+\b/g,
    // T3Code without a space is used by upstream protocol, bundle and native-module identifiers.
    /T3Code[A-Za-z0-9_-]*\b/gi,
    // Antigravity's MCP server identifier is an upstream protocol name, not product copy.
    /\bt3-code\b/g,
    /\/Applications\/mTalk\.app\b/g,
    /\bmTalk-darwin-(?:[A-Za-z0-9_.-]+|\$\{[^}]+\})/g,
    /\bmTalk\.app\b/g,
    /Contents\/MacOS\/mTalk\b/g,
    // Linux desktop identity remains stable so existing .desktop entries, URL handlers, and portal grants survive the rename.
    /com\.markwai\.mTalk\b/g,
    // These names are compatibility keys and legacy profile locations, not display copy.
    /mTalk \(Alpha\)/g,
    /mTalk \(Dev\)/g,
    /["']mTalk["']/g,
    /\bT3 Code install\b/g,
    /\bfork of \[T3 Code\]/g,
    /\bsource code of T3 Code\b/g,
    /\bT3 Code(?:'s)? trademarks?\b/g,
    /Written by mTalk:/g,
    /mTalk Local Desktop \(service attach\)/g,
    /Could not attach to the mTalk service(?:; the data folder is free, starting the app backend)?/g,
    /mTalk background service is unavailable/g,
    /Could not connect to the mTalk background service\./g,
    /mTalk (?:Desktop|Web)/g,
    /mTalk (?:Mobile|Fleet(?: (?:Feed|Peer))?)/g,
    /mTalk\+(?:Desktop|Web|Mobile|Fleet(?:\+(?:Feed|Peer))?)/g,
    /(?:LEGACY_LINK_CLIENT_NAME_PREFIX\s*=\s*["'])mTalk · /g,
    /(?:LINK_CLIENT_NAME_PREFIX\s*=\s*["'])mTalk · /g,
    // Peer session labels remain on the wire for mixed-version revocation.
    /mTalk · /g,
    /Written by mTalk/g,
    /mTalk \\\([^)]*\)/g,
    // These upstream fixtures exercise protocol input or historical user data, rather than copy.
    /T3 Code vs Gemini Token Volume/g,
    /hints:\s*\["\s*T3\s+Code\s*"/g,
    /speechHints\)\.toEqual\(\["T3 Code"\]\)/g,
    /["']T3 Code ["']/g,
    /term: "T3 Code", aliases: \[\]/g,
    /Open T3 Code and VSCode\./g,
    /mTalk builds recorded 150's index as 134, then 148, before upstream claimed each id\./g,
    /~\/mTalk\b/g,
    /mTalk Scratch/g,
    /upstream T3 Code/g,
    /mTalk only uses/g,
    /(?:github\.com\/|markwai\/)mTalk\b/g,
  ],
} as const;

// Keep this aligned with the source surface guarded by `upstream-brand` in invariants.ts.
// Translation catalogs and tests are included because they live beside source and should follow
// display-copy renames. Protected patterns keep compatibility fixtures and real identifiers stable.
const BRAND_PATH_RE =
  /^(?:apps|packages)\/(?!docs\/)[^/]+\/(?!ios\/(?:Pods|build)(?:\/|$)|\.generated(?:\/|$)).+|^docs\/user\/.+/;
const SOURCE_FILE_RE = /\.(?:json|md|ts|tsx|js|jsx|mjs|cjs|html|css|sh|webmanifest)$/;

export function isBrandPath(relativePath: string): boolean {
  return (
    BRAND_PATH_RE.test(relativePath) &&
    SOURCE_FILE_RE.test(relativePath) &&
    !/(?:\/fixtures\/|\/benchmarks\/|\/testkit\/|\.testkit\.ts$|\/UPSTREAM\.md$|acp-mock-agent\.ts$)/.test(
      relativePath,
    )
  );
}

/** Apply product copy replacements while preserving fork and upstream wire identifiers. */
export function applyBrandToText(text: string): string {
  const protectedValues: string[] = [];
  let output = text;
  for (const pattern of BRAND_MAP.protectedPatterns) {
    output = output.replace(pattern, (match) => {
      const token = `\u0000VELO_BRAND_PROTECTED_${protectedValues.length}\u0000`;
      protectedValues.push(match);
      return token;
    });
  }
  for (const replacement of BRAND_MAP.replacements) {
    output = output.replaceAll(replacement.from, replacement.to);
  }
  return output.replace(/\u0000VELO_BRAND_PROTECTED_(\d+)\u0000/g, (_, index: string) => {
    return protectedValues[Number(index)] ?? "";
  });
}

/** A conflict is brand-only when the fork side is exactly the map-applied merge base. */
export function isBrandOnlyChange(
  relativePath: string,
  baseContent: string,
  forkContent: string,
): boolean {
  return isBrandPath(relativePath) && applyBrandToText(baseContent) === forkContent;
}

function filesInPath(path: string): ReadonlyArray<string> {
  const stat = NodeFS.statSync(path);
  if (stat.isFile()) return [path];
  const files: string[] = [];
  for (const entry of NodeFS.readdirSync(path, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    files.push(...filesInPath(NodePath.join(path, entry.name)));
  }
  return files;
}

export function countUnbrandedUpstreamSpellings(text: string): number {
  let protectedText = text;
  let index = 0;
  for (const pattern of BRAND_MAP.protectedPatterns) {
    protectedText = protectedText.replace(
      pattern,
      () => `\u0000VELO_BRAND_PROTECTED_${index++}\u0000`,
    );
  }
  return protectedText.match(/T3(?:[ -]?Code)/g)?.length ?? 0;
}

export function applyBrandToPaths(rootDir: string, paths: ReadonlyArray<string>): string[] {
  const changed: string[] = [];
  for (const input of paths) {
    const absolute = NodePath.resolve(rootDir, input);
    if (!NodeFS.existsSync(absolute)) continue;
    for (const file of filesInPath(absolute)) {
      const relative = NodePath.relative(rootDir, file).replaceAll(NodePath.sep, "/");
      if (!isBrandPath(relative)) continue;
      const before = NodeFS.readFileSync(file, "utf8");
      const after = applyBrandToText(before);
      if (after === before) continue;
      NodeFS.writeFileSync(file, after, "utf8");
      changed.push(relative);
    }
  }
  return changed;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const rootDir = NodePath.resolve(import.meta.dirname, "../..");
  const paths = process.argv.slice(2).filter((path) => path !== "--");
  if (paths.length === 0) {
    console.error("Usage: vp run brand:apply -- <file-or-directory> [...]");
    process.exit(1);
  }
  const changed = applyBrandToPaths(rootDir, paths);
  for (const file of changed) console.log(`branded ${file}`);
}
