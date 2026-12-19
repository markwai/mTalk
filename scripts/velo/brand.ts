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
      path: /^apps\/server\/src\/cli\/pair\.ts$/,
      beforeProtection: true,
      replacements: [
        {
          from: "pairCommand: `npx t3@${target.descriptor.serverVersion} pair${baseDirArgs}`",
          to: "pairCommand: `velo pair${baseDirArgs}`",
        },
      ],
    },
    {
      path: /^apps\/server\/src\/cli\/install\.ts$/,
      beforeProtection: true,
      replacements: [
        {
          from: "reason: `A t3.cmd cannot run ${executable}, because the path has % or non-ASCII characters. Keep using npx t3.`,",
          to: "reason: `A velo.cmd cannot run ${executable}, because the path has % or non-ASCII characters. Keep using the velo command that came with the app.`,",
        },
      ],
    },
    {
      path: /^apps\/server\/src\/cli\/pair\.ts$/,
      replacements: [
        {
          from: "`Pair with the matching CLI instead: \\`${this.pairCommand}\\`.`,",
          to: "`Update or restart Velo so this CLI and the server run the same version, then run \\`${this.pairCommand}\\`.`,",
        },
        {
          from: "This URL works only from this machine's local network. From elsewhere, re-run with --tailscale or use T3 Connect.",
          to: "This URL works only from this machine's local network. From elsewhere, re-run with --tailscale or use SSH.",
        },
      ],
    },
    {
      path: /^apps\/server\/src\/cli\/environment\.ts$/,
      replacements: [
        {
          from: "Where the other environment answers: its T3 Connect, Tailscale, LAN or loopback address.",
          to: "Where the other environment answers: its tunnel, Tailscale, LAN or loopback address.",
        },
      ],
    },
    {
      path: /^apps\/server\/src\/cli\/auth\.ts$/,
      replacements: [
        {
          from: "Revoke an active session. A T3 Connect device's session takes the device's trust and other sessions with it; if approval for new devices is off, the device can connect again on its own.",
          to: "Revoke an active session.",
        },
      ],
    },
    {
      path: /^apps\/server\/src\/cli\/up\.ts$/,
      replacements: [
        {
          from: "Allow access through T3 Connect with your T3 account. Turn off with --no-connect.",
          to: "Unavailable: Velo has no cloud relay. Use --lan, Tailscale or SSH for remote access.",
        },
        {
          from: "Ask nothing. Keep the access settings; a new machine gets T3 Connect. A restart stops running agent turns.",
          to: "Ask nothing. Keep the access settings. A restart stops running agent turns.",
        },
        {
          from: '\n    { command: "velo up --connect", description: "Turn on T3 Connect. Keep other settings." },',
          to: "",
        },
        {
          from: 'userMessage: "T3 Connect is unavailable in this build.",',
          to: 'userMessage:\n        "Velo has no cloud relay, so --connect is unavailable. Use --lan for local access, or Tailscale or SSH for remote access.",',
        },
      ],
    },
    {
      path: /^apps\/server\/src\/preview\/(?:ServerBrowserStream|PreviewBrowserHost|ServerBrowser|PreviewBrowser)\.ts$/,
      beforeProtection: true,
      replacements: [
        { from: "T3's browser", to: "Velo's browser" },
        { from: "T3's headless browser", to: "Velo's headless browser" },
        { from: "T3's separate headless browser", to: "Velo's separate headless browser" },
        { from: "T3's home directory", to: "Velo's home directory" },
        { from: "T3 server", to: "Velo server" },
        { from: "Run T3 as", to: "Run Velo as" },
        { from: "T3 is installing", to: "Velo is installing" },
        { from: "`t3 browser setup`", to: "`velo browser setup`" },
        { from: "\\`t3 browser setup\\`", to: "\\`velo browser setup\\`" },
        {
          from: "T3CODE_SERVER_BROWSER_SANDBOX=0 t3 serve",
          to: "T3CODE_SERVER_BROWSER_SANDBOX=0 velo serve",
        },
        { from: "T3 could not", to: "Velo could not" },
      ],
    },
    {
      path: /^(?:apps\/server\/src\/preview\/ServerBrowserStream|packages\/client-runtime\/src\/preview\/serverBrowserStream)\.ts$/,
      replacements: [{ from: "sudo npx t3 browser setup", to: "sudo velo browser setup" }],
    },
    {
      path: /^apps\/web\/src\/components\/auth\/ConnectAgentSurface\.tsx$/,
      replacements: [{ from: "t3 auth pairing create", to: "velo auth pairing create" }],
    },
    {
      path: /^apps\/web\/src\/components\/onboarding\/WelcomePage\.tsx$/,
      replacements: [
        {
          from: '<code className="font-mono">t3</code>',
          to: '<code className="font-mono">velo</code>',
        },
      ],
    },
    {
      path: /^packages\/client-runtime\/src\/state\/device\.ts$/,
      replacements: [{ from: "T3 server chooses", to: "Velo server chooses" }],
    },
    {
      path: /^(?:packages\/contracts\/src\/device|apps\/server\/src\/device\/DeviceToolchain)\.ts$/,
      replacements: [{ from: "on the T3 server's PATH", to: "on the Velo server's PATH" }],
    },
    {
      path: /^packages\/ssh\/src\/tunnel\.ts$/,
      replacements: [
        { from: "T3 server", to: "Velo server" },
        { from: /\bt3 (?=(?:release|runner)\b)/g, to: "Velo " },
        { from: /\bt3 (?=(?:%s|version)\b)/g, to: "velo " },
      ],
    },
    {
      path: /^packages\/provider-core\/src\/server\/failure\.ts$/,
      replacements: [{ from: "T3 could not", to: "Velo could not" }],
    },
    {
      path: /^packages\/provider-muse\/src\/server\/(?:status|textGeneration)\.ts$/,
      replacements: [{ from: "on this T3 server host", to: "on this Velo server host" }],
    },
    {
      path: /^packages\/provider-pi\/src\/server\/adapter\.ts$/,
      replacements: [{ from: "active T3 turn", to: "active Velo turn" }],
    },
    {
      path: /^packages\/provider-acp-registry\/src\/server\/AcpRegistrySupport\.ts$/,
      replacements: [
        { from: "instead of T3's managed prefix", to: "instead of Velo's managed prefix" },
      ],
    },
    {
      path: /^apps\/server\/src\/binCli\.ts$/,
      replacements: [
        {
          from: "T3 Connect commands are unavailable: this build is missing T3 Connect public configuration.",
          to: "Velo has no cloud relay, so `velo connect` is unavailable. Use `velo up --lan`, Tailscale or SSH for remote access.",
        },
      ],
    },
    {
      path: /^apps\/server\/src\/cloud\/bootService\.ts$/,
      replacements: [
        {
          from: "Refusing to replace t3@${this.installedVersion} with older t3@${this.targetVersion}.",
          to: "Refusing to replace velo@${this.installedVersion} with older velo@${this.targetVersion}.",
        },
      ],
    },
    {
      path: /^apps\/server\/src\/cloud\/serviceLauncherClient\.ts$/,
      replacements: [{ from: "different t3 version", to: "different velo version" }],
    },
    {
      path: /^apps\/server\/src\/serviceLauncher\.ts$/,
      replacements: [
        { from: "Selected t3@${version}", to: "Selected velo@${version}" },
        { from: "at t3@${version}:", to: "at velo@${version}:" },
        { from: "Selected t3@${state.activeVersion}", to: "Selected velo@${state.activeVersion}" },
      ],
    },
    {
      path: /^apps\/server\/src\/cloud\/pinnedRuntime\.ts$/,
      replacements: [
        { from: "t3 release", to: "Velo release" },
        { from: "finding t3@${version}", to: "finding velo@${version}" },
      ],
    },
    {
      path: /^apps\/web\/src\/(?:connection\/platform\.ts|components\/settings\/(?:DiagnosticsSettings|AcpSessionManagementSection|ResourceTelemetryDiagnostics|CodexSetupSection)\.tsx)$/,
      replacements: [
        { from: "the T3 Server", to: "the Velo server" },
        { from: "T3 server", to: "Velo server" },
        { from: "T3 process", to: "Velo process" },
        { from: "T3 system footprint", to: "Velo system footprint" },
        { from: "known T3 operations", to: "known Velo operations" },
        { from: "T3 threads", to: "Velo threads" },
        { from: "T3 desktop", to: "Velo desktop" },
      ],
    },
    {
      path: /^packages\/shared\/src\/speechCopy\.ts$/,
      replacements: [
        { from: "T3 requests zero data retention", to: "Velo requests zero data retention" },
      ],
    },
    {
      path: /^packages\/client-runtime\/src\/t3ToolSummary\.ts$/,
      replacements: [
        { from: "Searched T3 tools", to: "Searched Velo tools" },
        { from: "Tried to search T3 tools", to: "Tried to search Velo tools" },
      ],
    },
    {
      path: /^packages\/shared\/src\/t3McpToolPresentationCopy\.ts$/,
      replacements: [
        {
          from: /(const DISPLAY_NAMES[^\n]*new Map\(\[\n)(?![\s\S]*"Search T3 tools")/g,
          to: '$1  ["Search T3 tools", msg("Search Velo tools")],\n',
        },
        { from: 'msg("Search T3 tools")', to: 'msg("Search Velo tools")' },
        { from: 'msg("Create T3 threads")', to: 'msg("Create Velo threads")' },
        { from: 'msg("Start a T3 thread")', to: 'msg("Start a Velo thread")' },
        { from: 'msg("List T3 threads")', to: 'msg("List Velo threads")' },
        { from: 'msg("Read a T3 thread")', to: 'msg("Read a Velo thread")' },
        { from: 'msg("Send to a T3 thread")', to: 'msg("Send to a Velo thread")' },
        { from: 'msg("Wait for a T3 thread")', to: 'msg("Wait for a Velo thread")' },
        { from: 'msg("Interrupt a T3 thread")', to: 'msg("Interrupt a Velo thread")' },
        { from: 'msg("Update T3 thread metadata")', to: 'msg("Update Velo thread metadata")' },
      ],
    },
    {
      path: /^packages\/client-runtime\/src\/work-log\/t3ToolSentences\.ts$/,
      replacements: [
        {
          from: /(\b(?:inProgress|completed|failed|declined|stopped|other): "[^"\n]*?)\bT3 (?=threads?\b|tools\b)/g,
          to: "$1Velo ",
        },
      ],
    },
    {
      path: /^apps\/web\/src\/(?:state\/desktopCliCommand\.ts|components\/settings\/BranchNamingSettings\.tsx|components\/ServerUpdateAction\.tsx)$/,
      replacements: [
        { from: "The t3 command", to: "The velo command" },
        { from: "the t3 command", to: "the velo command" },
        { from: "t3 or t3/ produces t3/add-search", to: "velo or velo/ produces velo/add-search" },
        { from: "restart t3 with", to: "restart Velo with" },
        { from: "Stop t3 on", to: "Stop Velo on" },
        { from: "installed t3 command", to: "installed velo command" },
      ],
    },
    {
      path: /^apps\/server\/src\/(?:diagnostics\/ProcessDiagnostics|persistence\/DatabaseMaintenance|cloud\/ConnectReachability)\.ts$/,
      replacements: [
        { from: "the T3 server process", to: "the Velo server process" },
        { from: "t3 commands on this machine", to: "velo commands on this machine" },
        {
          from: "reach the T3 server on this machine",
          to: "reach the Velo server on this machine",
        },
        { from: "signalable T3 backend descendant", to: "signalable Velo backend descendant" },
      ],
    },
    {
      path: /^apps\/server\/src\/policy\/policyTemplates\.ts$/,
      replacements: [{ from: 'Run "t3 policy check"', to: 'Run "velo policy check"' }],
    },
    {
      path: /^apps\/server\/src\/device\/SimlockDeviceHost\.ts$/,
      replacements: [{ from: "answer T3 could not read", to: "answer Velo could not read" }],
    },
    {
      path: /^apps\/server\/src\/provider\/AcpRegistrySessions\.ts$/,
      replacements: [{ from: "T3 thread", to: "Velo thread" }],
    },
    {
      path: /^apps\/server\/src\/environment\/ServerEnvironmentLabel\.ts$/,
      replacements: [{ from: '"T3 environment"', to: '"Velo environment"' }],
    },
    {
      path: /^apps\/server\/src\/provider\/CodexAuthCallbackPage\.ts$/,
      replacements: [{ from: "<strong>T3</strong> Code", to: "<strong>Velo</strong>" }],
    },
    {
      path: /^apps\/server\/src\/orchestration-v2\/Adapters\/ClaudeAdapter\.ts$/,
      replacements: [{ from: "T3 could not confirm Claude", to: "Velo could not confirm Claude" }],
    },
    {
      path: /^apps\/server\/src\/provider\/CodexManagedRuntime\.ts$/,
      replacements: [{ from: "Restart T3 and retry.", to: "Restart Velo and retry." }],
    },
    {
      path: /^apps\/server\/src\/(?:workflows\/Workflows|serviceLauncher)\.ts$/,
      replacements: [{ from: "T3 home", to: "Velo home" }],
    },
    {
      path: /^apps\/server\/src\/mcpApps\/McpSignIn\.ts$/,
      replacements: [{ from: "T3's MCP gateway", to: "Velo's MCP gateway" }],
    },
    {
      path: /^apps\/server\/src\/provider\/antigravityAuthSupport\.ts$/,
      replacements: [{ from: "The T3 runtime path", to: "The Velo runtime path" }],
    },
    {
      path: /^apps\/server\/src\/persistence\/Sqlite\.ts$/,
      replacements: [{ from: "Use the \\`t3\\`", to: "Use the \\`velo\\`" }],
    },
    {
      path: /^apps\/web\/src\/components\/chat\/ThreadDetailsMachineLoad\.tsx$/,
      replacements: [{ from: ">T3</span>", to: ">Velo</span>" }],
    },
    {
      path: /^apps\/web\/src\/components\/chat\/McpAppFrame\.tsx$/,
      replacements: [
        {
          from: "T3 could not ask for approval here.",
          to: "Velo could not ask for approval here.",
        },
      ],
    },
    {
      path: /^(?:apps\/mobile\/src\/features\/settings\/SettingsThreadRowsRouteScreen\.tsx|packages\/client-runtime\/src\/threadRowPreviewThreads\.ts)$/,
      beforeProtection: true,
      replacements: [
        { from: '"t3code"', to: '"velo"' },
        { from: '"T3"', to: '"V"' },
        { from: '"t3/mobile-workflows"', to: '"velo/mobile-workflows"' },
        { from: "pingdotgg/t3code", to: "markwai/mTalk" },
      ],
    },
    {
      path: /^apps\/mobile\/src\/features\/settings\/components\/BranchNamingSettings\.tsx$/,
      replacements: [
        { from: 'short: "t3"', to: 'short: "velo"' },
        { from: 'slash: "t3/"', to: 'slash: "velo/"' },
        { from: 'example: "t3/add-search"', to: 'example: "velo/add-search"' },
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
    {
      path: /^apps\/mobile\/src\/widgets\/SubscriptionUsage(?:\.android)?\.tsx$/,
      replacements: [
        { from: "Open T3", to: "Open Velo" },
        { from: "in T3", to: "in Velo" },
      ],
    },
    {
      path: /^apps\/mobile\/src\/widgets\/subscriptionUsageSnapshot\.ts$/,
      replacements: [{ from: 'app: "T3"', to: 'app: "Velo"' }],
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
