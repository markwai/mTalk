// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console -- Standalone build/release CLI script.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { computeShellBuildId } from "../../packages/shared/src/mtalk/overlay.ts";

const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../..",
);

function hashDirectoryFiles(
  rootDir: string,
  hash: NodeCrypto.Hash,
  prefix: string,
  options?: { readonly excludeExtensions?: ReadonlyArray<string> },
): void {
  if (!NodeFS.existsSync(rootDir)) return;
  const exclude = options?.excludeExtensions ?? [];
  const collect = (dir: string, relBase: string): Array<string> => {
    const entries = NodeFS.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    const results: Array<string> = [];
    for (const entry of entries) {
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const full = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...collect(full, rel));
      } else if (entry.isFile()) {
        if (exclude.some((ext) => entry.name.endsWith(ext))) continue;
        results.push(rel);
      }
    }
    return results;
  };
  for (const rel of collect(rootDir, "")) {
    hash.update(`F:${prefix}/${rel}\0`);
    hash.update(NodeFS.readFileSync(NodePath.join(rootDir, rel)));
    hash.update("\0");
  }
}

function hashSingleFile(filePath: string, hash: NodeCrypto.Hash, label: string): void {
  if (!NodeFS.existsSync(filePath)) return;
  hash.update(`S:${label}\0`);
  hash.update(NodeFS.readFileSync(filePath));
  hash.update("\0");
}

function readElectronVersion(repoRoot: string): string {
  const pkgPath = NodePath.join(repoRoot, "apps/desktop/package.json");
  const pkg = JSON.parse(NodeFS.readFileSync(pkgPath, "utf8")) as {
    readonly devDependencies?: Record<string, string>;
    readonly dependencies?: Record<string, string>;
  };
  const version = pkg.devDependencies?.electron ?? pkg.dependencies?.electron ?? "unknown";
  if (version === "catalog:") {
    const wsPath = NodePath.join(repoRoot, "pnpm-workspace.yaml");
    if (NodeFS.existsSync(wsPath)) {
      const ws = NodeFS.readFileSync(wsPath, "utf8");
      const match = /^\s*electron:\s*["']?([^"'\s#]+)["']?/m.exec(ws);
      if (match?.[1]) return match[1];
    }
  }
  return version;
}

/**
 * Deterministic shell compatibility hash computed from the built desktop Electron bundles,
 * Electron runtime version, desktop packaging metadata, and entitlements/fuses.
 */
export function computeShellCompatHash(repoRoot: string = REPO_ROOT): string {
  const distElectronDir = NodePath.join(repoRoot, "apps/desktop/dist-electron");
  if (!NodeFS.existsSync(NodePath.join(distElectronDir, "main.cjs"))) {
    throw new Error(
      `Expected built desktop bundle at ${distElectronDir}/main.cjs before computing shellCompatHash.`,
    );
  }
  const hash = NodeCrypto.createHash("sha256");
  hash.update(`electron:${readElectronVersion(repoRoot)}\0`);
  hashDirectoryFiles(distElectronDir, hash, "dist-electron", {
    excludeExtensions: [".map"],
  });
  hashDirectoryFiles(NodePath.join(repoRoot, "apps/desktop/resources"), hash, "desktop-resources");
  hashSingleFile(
    NodePath.join(repoRoot, "scripts/build-desktop-artifact.ts"),
    hash,
    "build-desktop-artifact.ts",
  );
  hashSingleFile(NodePath.join(repoRoot, "scripts/mtalk/sign-mac-app.sh"), hash, "sign-mac-app.sh");
  hashSingleFile(
    NodePath.join(repoRoot, "scripts/mtalk/entitlements.mac.plist"),
    hash,
    "entitlements.mac.plist",
  );
  return hash.digest("hex").slice(0, 32);
}

/**
 * Deterministic native/external runtime hash covering the externalized dependency closure,
 * lockfile resolutions, and bundled native helpers (`apple-speech`, `resource-monitor`,
 * `browser-secret`, `libghostty-vt`).
 */
export function computeNativeRuntimeHash(repoRoot: string = REPO_ROOT): string {
  const hash = NodeCrypto.createHash("sha256");
  hash.update(`electron:${readElectronVersion(repoRoot)}\0`);
  hashSingleFile(
    NodePath.join(repoRoot, "scripts/lib/cli-external-packages.ts"),
    hash,
    "cli-external-packages.ts",
  );
  hashSingleFile(
    NodePath.join(repoRoot, "scripts/lib/desktop-external-packages.ts"),
    hash,
    "desktop-external-packages.ts",
  );
  hashSingleFile(
    NodePath.join(repoRoot, "apps/desktop/package.json"),
    hash,
    "desktop/package.json",
  );
  hashSingleFile(NodePath.join(repoRoot, "apps/server/package.json"), hash, "server/package.json");
  hashSingleFile(NodePath.join(repoRoot, "pnpm-lock.yaml"), hash, "pnpm-lock.yaml");
  hashDirectoryFiles(NodePath.join(repoRoot, "native/apple-speech"), hash, "native-apple-speech");
  hashDirectoryFiles(
    NodePath.join(repoRoot, "native/resource-monitor"),
    hash,
    "native-resource-monitor",
  );
  hashDirectoryFiles(
    NodePath.join(repoRoot, "native/browser-secret"),
    hash,
    "native-browser-secret",
  );
  hashDirectoryFiles(NodePath.join(repoRoot, "native/libghostty-vt"), hash, "native-libghostty-vt");
  hashDirectoryFiles(NodePath.join(repoRoot, "patches"), hash, "patches");
  return hash.digest("hex").slice(0, 32);
}

/**
 * Deterministic app-code content build ID computed over `apps/server/dist` (including `client/`),
 * excluding `.map` sourcemaps.
 */
export function computeAppCodeBuildId(serverDistDir: string): string {
  const hash = NodeCrypto.createHash("sha256");
  hashDirectoryFiles(serverDistDir, hash, "appcode", { excludeExtensions: [".map"] });
  return hash.digest("hex").slice(0, 16);
}

export function stampAppBuildInfo(input: {
  readonly outputPath: string;
  readonly releaseTag: string;
  readonly commit: string;
  readonly builtAt?: string;
  readonly releaseRepo: string;
  readonly arch: string;
  readonly githubClientId: string | null;
  readonly repoRoot?: string;
  readonly serverDistDir?: string;
}) {
  const repoRoot = input.repoRoot ?? REPO_ROOT;
  const builtAt = input.builtAt ?? new Date().toISOString();
  const shellCompatHash = computeShellCompatHash(repoRoot);
  const nativeRuntimeHash = computeNativeRuntimeHash(repoRoot);
  const shellBuildId = computeShellBuildId({
    commit: input.commit,
    builtAt,
    shellCompatHash,
    nativeRuntimeHash,
  });
  const serverDistDir = input.serverDistDir ?? NodePath.join(repoRoot, "apps/server/dist");
  const appCodeBuildId = NodeFS.existsSync(NodePath.join(serverDistDir, "bin.mjs"))
    ? computeAppCodeBuildId(serverDistDir)
    : null;

  const info = {
    releaseTag: input.releaseTag,
    commit: input.commit,
    builtAt,
    releaseRepo: input.releaseRepo,
    arch: input.arch,
    githubClientId: input.githubClientId,
    shellCompatHash,
    nativeRuntimeHash,
    shellBuildId,
    appCodeBuildId,
  };
  NodeFS.writeFileSync(input.outputPath, `${JSON.stringify(info, null, 2)}\n`, "utf8");
  return info;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const cmd = args[0];

  const getArg = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };

  if (cmd === "print") {
    const shellCompatHash = computeShellCompatHash();
    const nativeRuntimeHash = computeNativeRuntimeHash();
    const serverDist = NodePath.join(REPO_ROOT, "apps/server/dist");
    const appCodeBuildId = NodeFS.existsSync(NodePath.join(serverDist, "bin.mjs"))
      ? computeAppCodeBuildId(serverDist)
      : null;
    process.stdout.write(
      `${JSON.stringify({ shellCompatHash, nativeRuntimeHash, appCodeBuildId })}\n`,
    );
  } else if (cmd === "stamp") {
    const outputPath = getArg("--output");
    const releaseTag = getArg("--tag");
    const commit = getArg("--commit");
    const releaseRepo = getArg("--repo") ?? "markwai/mTalk";
    const arch = getArg("--arch") ?? "arm64";
    if (!outputPath || !releaseTag || !commit) {
      console.error(
        "Usage: node scripts/mtalk/compat-hash.ts stamp --output <path> --tag <tag> --commit <sha> [--repo <repo>] [--arch <arch>]",
      );
      process.exit(1);
    }
    const stamped = stampAppBuildInfo({
      outputPath,
      releaseTag,
      commit,
      releaseRepo,
      arch,
      githubClientId:
        process.env.VELO_GITHUB_CLIENT_ID?.trim() ||
        process.env.MTALK_GITHUB_CLIENT_ID?.trim() ||
        null,
    });
    process.stdout.write(`${JSON.stringify(stamped)}\n`);
  } else {
    console.error("Usage: node scripts/mtalk/compat-hash.ts <print|stamp> ...");
    process.exit(1);
  }
}
