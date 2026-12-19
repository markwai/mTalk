#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone fork invariant guard runs with native Node APIs and reports violations before an Effect runtime exists.
/**
 * Automated Velo fork invariant guard (`vp run check:velo`).
 * Exits 0 only when all privacy, zero-telemetry, and identity invariants hold.
 * Must FAIL on upstream `pingdotgg/t3code` and PASS on `markwai/mTalk`.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import {
  applyBrandToText,
  BRAND_MAP,
  countUnbrandedUpstreamSpellings,
  isBrandPath,
  LEGACY_IDENTITY_FILES,
} from "./brand.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");

export interface Violation {
  readonly rule: string;
  readonly file: string;
  readonly detail: string;
}

const FORBIDDEN_PATHS = [
  "infra/relay",
  "infra/task-cache",
  "apps/marketing",
  "apps/mobile-nitro",
  ".task-cache.json",
  "apps/desktop/src/app/DesktopClerk.test.ts",
  "apps/web/src/cloud/managedAuth.test.ts",
] as const;

const ALLOWED_WORKFLOWS = new Set(["velo-ci.yml"]);

const FORBIDDEN_DEP_PATTERNS: ReadonlyArray<RegExp> = [
  /^@clerk\//,
  /^posthog/,
  /^expo-observe$/,
  /^@alchemy\.run\//,
];

const FORBIDDEN_HOST_PATTERNS: ReadonlyArray<{ readonly name: string; readonly re: RegExp }> = [
  { name: "PostHog analytics host", re: /\bingest\.t3\.codes\b/ },
  { name: "PostHog API key", re: /\bphc_[A-Za-z0-9]{16,}\b/ },
  { name: "Axiom telemetry host", re: /\bapi\.axiom\.co\b/ },
  { name: "Clerk host", re: /\bclerk\.t3\.codes\b/ },
  { name: "T3 Connect relay host", re: /\brelay\.t3\.codes\b/ },
];

const FORBIDDEN_PERSONAL_PATTERNS: ReadonlyArray<{ readonly name: string; readonly re: RegExp }> = [
  { name: "HammingHQ org reference", re: /\bhamminghq\b/i },
  { name: "Hamming email domain", re: /@hamming\.ai\b/i },
  {
    name: "Personal email address",
    re: /\b(?:markw90|markstevenwai)@gmail\.com\b|\bmarkswai@icloud\.com\b/i,
  },
  { name: "Personal coworker handle", re: /\bsumanyu\b/i },
  {
    name: "Hardcoded owner name in prompt or MCP",
    re: /\b(?:You are Mark's|Route Mark's|Only Mark)\b/,
  },
  { name: "Upstream T3 Code iOS App Store ID", re: /\bid6787819824\b|"6787819824"/ },
  {
    name: "Upstream T3 Code Google Play URL",
    re: /play\.google\.com\/store\/apps\/details\?id=com\.t3tools\.t3code\b/,
  },
];

const IDENTITY_CHECKS: ReadonlyArray<{
  readonly file: string;
  readonly mustContain: RegExp;
  readonly label: string;
}> = [
  {
    file: "apps/server/src/config.ts",
    mustContain: /DEFAULT_PORT\s*=\s*4773\b/,
    label: "Server DEFAULT_PORT must be 4773",
  },
  {
    file: "apps/desktop/src/app/DesktopApp.ts",
    mustContain: /DEFAULT_DESKTOP_BACKEND_PORT\s*=\s*4773\b/,
    label: "Desktop DEFAULT_DESKTOP_BACKEND_PORT must be 4773",
  },
  {
    file: "scripts/velo/mobile-identity.ts",
    mustContain: new RegExp(
      `production: identity\\("${BRAND_MAP.productName}", "velo", "com\\.markwai\\.velo", \\["mtalk"\\]\\)`,
    ),
    label: `Mobile production app must be ${BRAND_MAP.productName}, scheme velo (still answering mtalk), bundle ID com.markwai.velo`,
  },
  ...(
    [
      ["PRODUCT_NAME", BRAND_MAP.productName],
      ["HOME_DIRNAME", ".velo"],
      ["HOME_ENV", "VELO_HOME"],
      ["CLI_NAME", "velo"],
      ["URL_SCHEME", "velo"],
      ["MAC_BUNDLE_ID", "com.markwai.velo"],
      ["LAUNCHD_LABEL", "com.markwai.velo.service"],
    ] as const
  ).map(([name, value]) => ({
    file: "packages/shared/src/productIdentity.ts",
    mustContain: new RegExp(`export const ${name} = "${value.replaceAll(".", "\\.")}";`),
    label: `${name} must be ${value}`,
  })),
  // Each of these keeps an install from before the rename working; dropping one strands it.
  ...(
    [
      ["LEGACY_HOME_DIRNAME", ".mtalk"],
      ["LEGACY_HOME_ENV", "MTALK_HOME"],
      ["LEGACY_CLI_NAME", "mtalk"],
      ["LEGACY_URL_SCHEME", "mtalk"],
      ["LEGACY_LAUNCHD_LABEL", "com.markwai.mtalk.service"],
      ["LEGACY_LINK_CLIENT_NAME_PREFIX", "mTalk · "],
      ["LEGACY_APP_DB_FILENAME", "mtalk-app.sqlite"],
      ["LEGACY_PROFILE_FILENAME", "mtalk-profile.json"],
      ["LEGACY_UPDATE_LOG_FILENAME", "mtalk-update.log"],
      ["LEGACY_WS_METHOD_PREFIX", "mtalk."],
      ["LEGACY_API_ROUTE_PREFIX", "/api/mtalk/"],
    ] as const
  ).map(([name, value]) => ({
    file: "packages/shared/src/legacyIdentity.ts",
    mustContain: new RegExp(`export const ${name} = "${value.replaceAll(".", "\\.")}";`),
    label: `${name} must stay ${JSON.stringify(value)} so installs from before the rename keep working`,
  })),
  {
    file: "apps/server/src/velo/remote/VeloUpdateService.ts",
    mustContain: /macArchiveName = \(arch: string\) => `Velo-macos-\$\{arch\}\.tar\.gz`/,
    label:
      "The updater's asset must stay Velo-macos-*: builds from before the bundle ID changed look for Velo-darwin-* and must find no update",
  },
  {
    file: "apps/mobile/app.config.ts",
    mustContain: /iosBundleIdentifier: MOBILE_IDENTITY\.production\.bundleId/,
    label: "Mobile app config must take its identity from scripts/velo/mobile-identity.ts",
  },
  {
    file: "apps/desktop/package.json",
    mustContain: new RegExp(`"productName":\\s*"${BRAND_MAP.productName}"`),
    label: `Desktop productName must be ${BRAND_MAP.productName}`,
  },
  {
    file: "scripts/build-desktop-artifact.ts",
    mustContain: /const stagePackageJson:\s*StagePackageJson\s*=\s*\{[\s\S]*?\n\s*name:\s*"mtalk",/,
    label:
      'Packaged desktop package name must stay "mtalk": Electron names the Keychain item that encrypts every saved secret after it',
  },
  {
    file: "apps/server/src/telemetry/AnalyticsService.ts",
    mustContain: /disabled|no-op|noop/i,
    label: "Server AnalyticsService must remain disabled",
  },
  {
    file: "apps/mobile/src/features/cloud/publicConfig.ts",
    mustContain: /return false;/,
    label: "Mobile hasCloudPublicConfig must return false",
  },
];

function isForbiddenDep(name: string): boolean {
  return FORBIDDEN_DEP_PATTERNS.some((re) => re.test(name));
}

function listTrackedFiles(rootDir: string): ReadonlyArray<string> {
  try {
    const out = NodeChildProcess.execFileSync("git", ["ls-files"], {
      cwd: rootDir,
      encoding: "utf8",
      // The default 1 MB is smaller than this repo's file list, and the overflow threw into the
      // catch below, so every file-based rule ran on nothing.
      maxBuffer: 256 * 1024 * 1024,
    });
    return (
      out
        .split("\n")
        .map((line) => line.trim())
        // `.repos/` holds vendored read-only references, not code the app ships.
        .filter((line) => line.length > 0 && !line.startsWith(".repos/"))
    );
  } catch {
    return [];
  }
}

export function checkInvariants(rootDir: string = REPO_ROOT): ReadonlyArray<Violation> {
  const violations: Violation[] = [];

  // 1. Forbidden paths must not exist.
  for (const rel of FORBIDDEN_PATHS) {
    if (NodeFS.existsSync(NodePath.join(rootDir, rel))) {
      violations.push({
        rule: "forbidden-path",
        file: rel,
        detail: `Forbidden upstream path exists: ${rel}`,
      });
    }
  }

  // 2. Workflow allowlist.
  const workflowDir = NodePath.join(rootDir, ".github/workflows");
  if (NodeFS.existsSync(workflowDir)) {
    for (const entry of NodeFS.readdirSync(workflowDir)) {
      if (!ALLOWED_WORKFLOWS.has(entry)) {
        violations.push({
          rule: "forbidden-workflow",
          file: `.github/workflows/${entry}`,
          detail: `Non-allowlisted workflow present: ${entry}`,
        });
      }
    }
  }

  // 3. Forbidden dependencies in package.json files and pnpm-workspace.yaml.
  const tracked = listTrackedFiles(rootDir);
  const manifestFiles = tracked.filter((f) => f === "package.json" || f.endsWith("/package.json"));
  for (const rel of manifestFiles) {
    const full = NodePath.join(rootDir, rel);
    if (!NodeFS.existsSync(full)) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(NodeFS.readFileSync(full, "utf8")) as Record<string, unknown>;
    } catch {
      continue;
    }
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
          violations.push({
            rule: "forbidden-dependency",
            file: rel,
            detail: `Forbidden dependency "${depName}" in ${section}`,
          });
        }
      }
    }
  }

  const workspaceYaml = NodePath.join(rootDir, "pnpm-workspace.yaml");
  if (NodeFS.existsSync(workspaceYaml)) {
    const content = NodeFS.readFileSync(workspaceYaml, "utf8");
    for (const line of content.split("\n")) {
      const m = /^\s*["']?([@a-zA-Z0-9._/-]+)["']?\s*:/.exec(line);
      if (m?.[1] && isForbiddenDep(m[1])) {
        violations.push({
          rule: "forbidden-catalog-dependency",
          file: "pnpm-workspace.yaml",
          detail: `Forbidden catalog entry "${m[1]}"`,
        });
      }
    }
  }

  // 4. Forbidden outbound hosts in non-test source files.
  const sourceFiles = tracked.filter(
    (f) =>
      (f.startsWith("apps/") || f.startsWith("packages/")) &&
      /\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(f) &&
      !/(?:\.test\.|\.spec\.|\/testkit\/|\/fixtures\/)/.test(f) &&
      !f.startsWith("scripts/velo/"),
  );
  for (const rel of sourceFiles) {
    const full = NodePath.join(rootDir, rel);
    if (!NodeFS.existsSync(full)) continue;
    const text = NodeFS.readFileSync(full, "utf8");
    for (const { name, re } of FORBIDDEN_HOST_PATTERNS) {
      if (re.test(text)) {
        violations.push({
          rule: "forbidden-host",
          file: rel,
          detail: `Contains ${name} (${re.source})`,
        });
      }
    }
  }

  // 4b. No personal/org references or upstream store IDs in product code, tests, EAS config, or locales.
  const personalCheckFiles = tracked.filter(
    (f) =>
      f === "apps/mobile/eas.json" ||
      ((f.startsWith("apps/") || f.startsWith("packages/")) &&
        (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(f) ||
          /^apps\/[^/]+\/src\/i18n\/translations\/[^/]+\.json$/.test(f))),
  );
  for (const rel of personalCheckFiles) {
    const full = NodePath.join(rootDir, rel);
    if (!NodeFS.existsSync(full)) continue;
    const text = NodeFS.readFileSync(full, "utf8");
    for (const { name, re } of FORBIDDEN_PERSONAL_PATTERNS) {
      if (re.test(text)) {
        violations.push({
          rule: "personal-org-leak",
          file: rel,
          detail: `Contains ${name} (${re.source})`,
        });
      }
    }
  }

  // Deep links must default to velo://; upstream spells its scheme as a bare "t3code" default.
  const upstreamSchemeDefault =
    /APP_SCHEME = \/\^t3code|scheme = "t3code"|\?\? "t3code"|getString\("scheme", "t3code"\)/;
  for (const rel of [
    ...sourceFiles,
    ...tracked.filter((f) => f.startsWith("apps/mobile/modules/") && f.endsWith(".kt")),
  ]) {
    const full = NodePath.join(rootDir, rel);
    if (!NodeFS.existsSync(full)) continue;
    const match = upstreamSchemeDefault.exec(NodeFS.readFileSync(full, "utf8"));
    if (match) {
      violations.push({
        rule: "upstream-scheme",
        file: rel,
        detail: `Defaults to upstream's t3code scheme (${match[0]}); use velo`,
      });
    }
  }

  // Dev scripts may read T3 Code's home to copy test data; product code must never use it.
  const upstreamHomePath = /homedir\(\)\s*,\s*["'`]\.t3["'`]/;
  for (const rel of sourceFiles.filter((f) => !f.includes("/scripts/"))) {
    const full = NodePath.join(rootDir, rel);
    if (!NodeFS.existsSync(full)) continue;
    const match = upstreamHomePath.exec(NodeFS.readFileSync(full, "utf8"));
    if (match) {
      violations.push({
        rule: "upstream-home-path",
        file: rel,
        detail: `Uses T3 Code's home (${match[0]}); use defaultProductHome()`,
      });
    }
  }

  const upstreamDevicePath = /\.t3(?:\/device\b|["'`]\s*,\s*["'`]device["'`])/;
  for (const rel of sourceFiles) {
    const full = NodePath.join(rootDir, rel);
    if (!NodeFS.existsSync(full)) continue;
    const match = upstreamDevicePath.exec(NodeFS.readFileSync(full, "utf8"));
    if (match) {
      violations.push({
        rule: "upstream-device-path",
        file: rel,
        detail: `Uses upstream's device directory (${match[0]}); use the data folder's device directory`,
      });
    }
  }

  // Names from before the rename (the data folder, URL scheme and bundle ids) live in one module,
  // where the code that still accepts them reads them. Spelled anywhere else they are a leftover.
  // The update service embeds the swap script, which resolves an old data folder in shell.
  const legacyIdentifier =
    /(?:~|HOME|%s)\/\.mtalk\b|["'`]\.mtalk["'`/]|\bmtalk(?:-dev|-preview)?:\/\/|com\.markwai\.m[tT]alk\b|["'`]\/api\/mtalk\/|["'`]mtalk-(?:app\.sqlite|profile\.json|update\.log|fleet-settings\.json|tunnel\.json)["'`]/;
  const legacyIdentifierAllowed = new Set([
    ...LEGACY_IDENTITY_FILES,
    "apps/server/src/velo/remote/VeloUpdateService.ts",
  ]);
  for (const rel of [
    ...sourceFiles,
    ...tracked.filter((f) => /^apps\/mobile\/(?:modules|plugins)\/.+\.(?:swift|kt|cjs)$/.test(f)),
  ]) {
    if (legacyIdentifierAllowed.has(rel) || rel.includes("/scripts/")) continue;
    const full = NodePath.join(rootDir, rel);
    if (!NodeFS.existsSync(full)) continue;
    const match = legacyIdentifier.exec(NodeFS.readFileSync(full, "utf8"));
    if (match) {
      violations.push({
        rule: "legacy-identity",
        file: rel,
        detail: `Spells a name from before the rename (${match[0]}); use packages/shared/src/productIdentity.ts, or legacyIdentity.ts where an old install must still be read`,
      });
    }
  }

  // A merge that takes upstream's copy of a file whole brings its product name back.
  const brandFiles = tracked.filter(isBrandPath);
  for (const rel of brandFiles) {
    const full = NodePath.join(rootDir, rel);
    if (!NodeFS.existsSync(full)) continue;
    const count = countUnbrandedUpstreamSpellings(NodeFS.readFileSync(full, "utf8"));
    if (count > 0) {
      violations.push({
        rule: "upstream-brand",
        file: rel,
        detail: `Says an upstream product name ${count} time(s); it should say ${BRAND_MAP.productName}`,
      });
    }
    const text = NodeFS.readFileSync(full, "utf8");
    if (applyBrandToText(text, rel) !== text) {
      violations.push({
        rule: "brand-map-not-idempotent",
        file: rel,
        detail: "brand:apply would still change this brand-surface file",
      });
    }
  }

  // Tooling that builds, installs or opens the mobile app must read scripts/velo/mobile-identity.ts.
  // Upstream hardcodes its own app in these files, and a merge brings that back.
  const upstreamMobileIdentity =
    /com\.t3tools\.t3code(?:\.dev|\.preview)?["`]|t3code(?:-dev|-preview)?:\/\/|["`/]T3Code(?:Dev)?[."`]|"t3code-dev"/;
  const toolingFiles = tracked.filter(
    (f) =>
      ((f.startsWith("scripts/") && !f.startsWith("scripts/velo/")) ||
        f.startsWith(".agents/skills/test-t3-mobile/")) &&
      /\.(?:ts|sh|md)$/.test(f) &&
      !f.startsWith("scripts/build-desktop-artifact"),
  );
  for (const rel of toolingFiles) {
    const full = NodePath.join(rootDir, rel);
    if (!NodeFS.existsSync(full)) continue;
    const match = upstreamMobileIdentity.exec(NodeFS.readFileSync(full, "utf8"));
    if (match) {
      violations.push({
        rule: "upstream-mobile-identity",
        file: rel,
        detail: `Names upstream's mobile app (${match[0]}); read scripts/velo/mobile-identity.ts instead`,
      });
    }
  }

  // 5. Required Velo identity & disabled-feature checks.
  for (const check of IDENTITY_CHECKS) {
    const full = NodePath.join(rootDir, check.file);
    if (!NodeFS.existsSync(full)) {
      violations.push({
        rule: "identity-missing-file",
        file: check.file,
        detail: `Missing expected file for check: ${check.label}`,
      });
      continue;
    }
    const text = NodeFS.readFileSync(full, "utf8");
    if (!check.mustContain.test(text)) {
      violations.push({
        rule: "identity-mismatch",
        file: check.file,
        detail: check.label,
      });
    }
  }

  // The packaged executable name follows desktop productName. Keep updater identity checks in sync.
  const desktopPackagePath = NodePath.join(rootDir, "apps/desktop/package.json");
  if (NodeFS.existsSync(desktopPackagePath)) {
    try {
      const desktopPackage = JSON.parse(NodeFS.readFileSync(desktopPackagePath, "utf8")) as {
        productName?: unknown;
      };
      if (typeof desktopPackage.productName === "string") {
        const updaterFiles = [
          "apps/server/src/velo/remote/VeloUpdateService.ts",
          "scripts/update-velo-mac.sh",
          "scripts/velo/install-mac-release.sh",
        ] as const;
        for (const rel of updaterFiles) {
          const full = NodePath.join(rootDir, rel);
          if (!NodeFS.existsSync(full)) continue;
          const text = NodeFS.readFileSync(full, "utf8");
          if (!text.includes(`Contents/MacOS/${desktopPackage.productName}`)) {
            violations.push({
              rule: "desktop-executable-name",
              file: rel,
              detail: `Updater expected executable must be Contents/MacOS/${desktopPackage.productName}`,
            });
          }
          if (
            /Contents\/MacOS\/mTalk\b|["']MacOS["']\s*,\s*["']mTalk["']|path\.join\([^)]*["']MacOS["']\s*,\s*["']mTalk["']/.test(
              text,
            )
          ) {
            violations.push({
              rule: "legacy-desktop-executable-name",
              file: rel,
              detail: "Updater must not refer to the legacy Contents/MacOS/mTalk executable",
            });
          }
        }
      }
    } catch {
      // The package identity check above reports malformed or missing source through other guards.
    }
  }

  // 6. Wire compatibility check (peer link software ID stays t3code-peer-link).
  const contractsAuthFile = NodePath.join(rootDir, "packages/contracts/src/auth.ts");
  if (NodeFS.existsSync(contractsAuthFile)) {
    const text = NodeFS.readFileSync(contractsAuthFile, "utf8");
    if (!text.includes('"t3code-peer-link"')) {
      violations.push({
        rule: "wire-compat",
        file: "packages/contracts/src/auth.ts",
        detail: 'Peer link wire ID "t3code-peer-link" must not be rebranded',
      });
    }
  }

  return violations;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const targetDir = process.argv[2] ? NodePath.resolve(process.argv[2]) : REPO_ROOT;
  const violations = checkInvariants(targetDir);
  if (violations.length === 0) {
    console.log("check:velo PASSED (0 violations).");
    process.exit(0);
  }
  console.error(`check:velo FAILED (${violations.length} violation(s)):`);
  for (const v of violations) {
    console.error(`  [${v.rule}] ${v.file}: ${v.detail}`);
  }
  process.exit(1);
}
