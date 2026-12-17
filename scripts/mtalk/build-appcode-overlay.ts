// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Standalone overlay build & packaging script.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  computeAppCodeBuildId,
  computeNativeRuntimeHash,
  computeShellCompatHash,
} from "./compat-hash.ts";

const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../..",
);

function getArg(args: ReadonlyArray<string>, flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function hasFlag(args: ReadonlyArray<string>, flag: string): boolean {
  return args.includes(flag);
}

function sha256File(filePath: string): string {
  return NodeCrypto.createHash("sha256")
    .update(NodeFS.readFileSync(filePath))
    .digest("hex")
    .toLowerCase();
}

function copyTreeWithoutMaps(srcDir: string, dstDir: string): void {
  NodeFS.mkdirSync(dstDir, { recursive: true });
  for (const entry of NodeFS.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      throw new Error(
        `Refusing symlink in app-code overlay source: ${NodePath.join(srcDir, entry.name)}`,
      );
    }
    const src = NodePath.join(srcDir, entry.name);
    const dst = NodePath.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeWithoutMaps(src, dst);
    } else if (entry.isFile() && !entry.name.endsWith(".map")) {
      NodeFS.copyFileSync(src, dst);
    }
  }
}

function runCommand(command: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv): void {
  // Send build logs to stderr so stdout stays strictly the single JSON summary line.
  const res = NodeChildProcess.spawnSync(command, [...args], {
    cwd: REPO_ROOT,
    stdio: ["inherit", 2, 2],
    env: { ...process.env, ...env },
  });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${command} ${args.join(" ")}`);
  }
}

function main(): void {
  const args = process.argv.slice(2);
  const skipBuild = hasFlag(args, "--skip-build");
  const outTar = getArg(args, "--out-tar");
  const outManifest = getArg(args, "--out-manifest");
  const fullAppTar = getArg(args, "--full-app-tar");
  const releaseTag = getArg(args, "--tag");
  const commit = getArg(args, "--commit");
  const arch = getArg(args, "--arch") ?? "arm64";
  const builtAt = getArg(args, "--built-at") ?? new Date().toISOString();

  const buildNonce = `${commit ?? "local"}-${Date.now().toString(36)}`;

  if (!skipBuild) {
    const vpBin = NodeFS.existsSync(NodePath.join(REPO_ROOT, "node_modules/.bin/vp"))
      ? NodePath.join(REPO_ROOT, "node_modules/.bin/vp")
      : "vp";
    // `t3#build` depends on `@t3tools/web#build` (uncached), so invoking it once with
    // `VITE_MTALK_BUILD_ID` builds web once with the nonce and bundles server+client together.
    runCommand(vpBin, ["run", "--filter", "t3", "build"], {
      VITE_MTALK_BUILD_ID: buildNonce,
    });
    runCommand(process.execPath, [
      NodePath.join(REPO_ROOT, "scripts/apply-web-brand-assets.ts"),
      "production",
      "apps/server/dist/client",
    ]);
  }

  const serverDist = NodePath.join(REPO_ROOT, "apps/server/dist");
  if (
    !NodeFS.existsSync(NodePath.join(serverDist, "bin.mjs")) ||
    !NodeFS.existsSync(NodePath.join(serverDist, "client", "index.html"))
  ) {
    throw new Error(`Expected built server + client output at ${serverDist}`);
  }

  const appCodeBuildId = computeAppCodeBuildId(serverDist);

  if (outTar) {
    const tmpStage = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-appcode-pack-"));
    try {
      copyTreeWithoutMaps(serverDist, tmpStage);
      NodeFS.mkdirSync(NodePath.dirname(outTar), { recursive: true });
      const tarRes = NodeChildProcess.spawnSync(
        "/usr/bin/tar",
        ["-czf", outTar, "-C", tmpStage, "."],
        {
          stdio: ["inherit", 2, 2],
        },
      );
      if (tarRes.status !== 0) {
        throw new Error(`tar packaging failed for ${outTar}`);
      }
    } finally {
      NodeFS.rmSync(tmpStage, { recursive: true, force: true });
    }
  }

  if (outManifest) {
    if (!outTar || !fullAppTar || !releaseTag || !commit) {
      throw new Error("--out-manifest requires --out-tar, --full-app-tar, --tag, and --commit.");
    }
    const shellCompatHash = computeShellCompatHash(REPO_ROOT);
    const nativeRuntimeHash = computeNativeRuntimeHash(REPO_ROOT);
    const manifest = {
      schemaVersion: 1 as const,
      releaseTag,
      commit,
      builtAt,
      arch,
      platform: "darwin" as const,
      shellCompatHash,
      nativeRuntimeHash,
      appCode: {
        assetName: NodePath.basename(outTar),
        sha256: sha256File(outTar),
        sizeBytes: NodeFS.statSync(outTar).size,
        buildId: appCodeBuildId,
      },
      fullApp: {
        assetName: NodePath.basename(fullAppTar),
        sha256: sha256File(fullAppTar),
        sizeBytes: NodeFS.statSync(fullAppTar).size,
      },
    };
    NodeFS.mkdirSync(NodePath.dirname(outManifest), { recursive: true });
    NodeFS.writeFileSync(outManifest, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  }

  process.stdout.write(`${JSON.stringify({ appCodeBuildId, serverDist })}\n`);
}

if (import.meta.main) {
  main();
}
