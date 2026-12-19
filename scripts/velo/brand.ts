#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- This standalone fork tool runs before the workspace runtime is available.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * The product-facing brand map. Keep identifiers and upstream-owned names out of this map. Names
 * an install from before the rename still uses live in LEGACY_IDENTITY_FILES, which the map skips;
 * any other "mTalk" is display copy, so protect a pattern only when it is a real identifier.
 */
export const BRAND_MAP = {
  productName: "Velo",
  upstreamDisplaySpellings: ["T3 Code", "T3-Code"],
  replacements: [
    { from: "T3-Code", to: "Velo" },
    { from: "T3 Code", to: "Velo" },
    { from: "mTalk", to: "Velo" },
  ],
  pathReplacements: [
    {
      path: /^(?:apps\/server\/src\/cli\/(?!.*\.test\.ts$)|apps\/server\/src\/binCli\.ts$|apps\/desktop\/src\/app\/DesktopCliCommand\.ts$)/,
      replacements: [
        // Lowercase t3 is the upstream CLI spelling in prose and command examples. Keep
        // identifiers, URLs and ~/.t3 paths unchanged by requiring command punctuation after it.
        { from: /\bt3(?=\s|@|`)/g, to: "velo" },
        { from: "\\`t3\\`", to: "\\`velo\\`" },
        { from: "T3's browser", to: "Velo's browser" },
        { from: "T3 server", to: "Velo server" },
        { from: "T3 home", to: "Velo home" },
        { from: "T3 CLI", to: "Velo CLI" },
        { from: "Start T3", to: "Start Velo" },
        { from: "Restart T3", to: "Restart Velo" },
        { from: "this t3", to: "this Velo" },
        { from: "downloading t3", to: "downloading Velo" },
        { from: "Could not install t3", to: "Could not install Velo" },
        { from: "beside another t3", to: "beside another velo" },
      ],
    },
    {
      path: /^apps\/server\/src\/cli\/uninstall\.ts$/,
      beforeProtection: true,
      replacements: [
        {
          from: "This t3 runs from a Node script, so it was installed by npm or built from source. Remove it the same way (`npm uninstall -g t3`, or delete the checkout).",
          to: "This Velo runs from a Node script or a source checkout. Delete the checkout to remove it.",
        },
      ],
    },
    {
      path: /^apps\/web\/src\/components\/settings\/settingsSearch\.ts$/,
      replacements: [{ from: 'msg("t3 command")', to: 'msg("velo command")' }],
    },
    {
      path: /^apps\/web\/src\/components\/settings\/LinkedEnvironmentsSettings\.tsx$/,
      replacements: [{ from: "t3 pair", to: "velo pair" }],
    },
    {
      path: /^apps\/web\/src\/components\/settings\/LinkEnvironmentDialog\.browser\.test\.tsx$/,
      replacements: [{ from: "t3 pair", to: "velo pair" }],
    },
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
    // The GitHub repository keeps its name, so release, raw-file and issue URLs stay valid.
    /\bmarkwai\/mTalk\b/g,
    /\bT3 Code install\b/g,
    /\bfork of \[T3 Code\]/g,
    /\bsource code of T3 Code\b/g,
    /\bT3 Code(?:'s)? trademarks?\b/g,
    // These upstream fixtures exercise protocol input or historical user data, rather than copy.
    /T3 Code vs Gemini Token Volume/g,
    /hints:\s*\["\s*T3\s+Code\s*"/g,
    /speechHints\)\.toEqual\(\["T3 Code"\]\)/g,
    /["']T3 Code ["']/g,
    /term: "T3 Code", aliases: \[\]/g,
    /Open T3 Code and VSCode\./g,
    /mTalk builds recorded 150's index as 134, then 148, before upstream claimed each id\./g,
    /upstream T3 Code/g,
  ],
} as const;

// These upstream package and launcher spellings are only protected in CLI source. Applying them
// to user docs would hide ordinary product-copy replacements such as "T3 Code's update button".
const CLI_PROTECTED_PATTERNS = [
  /\.t3\b/g,
  /runtime\/versions\/<version>\/t3\b/g,
  /\b(?:npx|bunx) t3(?=\s|@|`)/g,
  /\bpnpm dlx t3(?=\s|@|`)/g,
  /\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|uninstall|un|remove|rm)\b[^`\n]*?\bt3(?=\s|@|`|$)/g,
  /`t3`(?= script| launchers)/g,
  /`t3@\$\{channel\}`/g,
] as const;

function isCliSourcePath(relativePath: string | undefined): boolean {
  return (
    relativePath !== undefined &&
    (/^apps\/server\/src\/cli\//.test(relativePath) ||
      relativePath === "apps/server/src/binCli.ts" ||
      relativePath === "apps/desktop/src/app/DesktopCliCommand.ts")
  );
}

// Keep this aligned with the source surface guarded by `upstream-brand` in invariants.ts.
// Translation catalogs and tests are included because they live beside source and should follow
// display-copy renames. Protected patterns keep compatibility fixtures and real identifiers stable.
const BRAND_PATH_RE =
  /^(?:apps|packages)\/(?!docs\/)[^/]+\/(?!ios\/(?:Pods|build)(?:\/|$)|\.generated(?:\/|$)).+|^docs\/user\/.+/;
// Native sources and bundle resources carry display copy too: permission prompts, error text,
// installer artwork and store metadata.
const SOURCE_FILE_RE =
  /\.(?:json|md|ts|tsx|mts|js|jsx|mjs|cjs|html|css|sh|webmanifest|swift|kt|podspec|xml|svg|plist|strings)$/;

/** The only brand-surface files that may spell the product's former name. */
export const LEGACY_IDENTITY_FILES: ReadonlySet<string> = new Set([
  "packages/shared/src/legacyIdentity.ts",
]);

export function isBrandPath(relativePath: string): boolean {
  return (
    !LEGACY_IDENTITY_FILES.has(relativePath) &&
    BRAND_PATH_RE.test(relativePath) &&
    SOURCE_FILE_RE.test(relativePath) &&
    !/(?:\/fixtures\/|\/benchmarks\/|\/testkit\/|\.testkit\.ts$|\/UPSTREAM\.md$|acp-mock-agent\.ts$)/.test(
      relativePath,
    )
  );
}

/** Apply product copy replacements while preserving fork and upstream wire identifiers. */
export function applyBrandToText(text: string, relativePath?: string): string {
  const protectedValues: string[] = [];
  let output = text;
  const pathRules =
    relativePath === undefined
      ? []
      : BRAND_MAP.pathReplacements.filter((rule) => rule.path.test(relativePath));
  const applyReplacement = (
    value: string,
    replacement: { readonly from: string | RegExp; readonly to: string },
  ) =>
    typeof replacement.from === "string"
      ? value.replaceAll(replacement.from, replacement.to)
      : value.replace(replacement.from, replacement.to);
  for (const rule of pathRules) {
    if (!("beforeProtection" in rule) || !rule.beforeProtection) continue;
    for (const replacement of rule.replacements) output = applyReplacement(output, replacement);
  }
  const protectedPatterns = isCliSourcePath(relativePath)
    ? [...BRAND_MAP.protectedPatterns, ...CLI_PROTECTED_PATTERNS]
    : BRAND_MAP.protectedPatterns;
  for (const pattern of protectedPatterns) {
    output = output.replace(pattern, (match) => {
      const token = `\u0000VELO_BRAND_PROTECTED_${protectedValues.length}\u0000`;
      protectedValues.push(match);
      return token;
    });
  }
  for (const replacement of BRAND_MAP.replacements) {
    output = output.replaceAll(replacement.from, replacement.to);
  }
  for (const rule of pathRules) {
    if ("beforeProtection" in rule && rule.beforeProtection) continue;
    for (const replacement of rule.replacements) {
      output = applyReplacement(output, replacement);
    }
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
  return isBrandPath(relativePath) && applyBrandToText(baseContent, relativePath) === forkContent;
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
      const after = applyBrandToText(before, relative);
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
