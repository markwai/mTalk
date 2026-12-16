// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Standalone Node archive extraction and atomic generation staging helper.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  MTALK_OVERLAY_META_FILE,
  overlayCurrentLinkPath,
  overlayGenerationDir,
  overlayRequestPath,
  overlayShellRoot,
  sanitizeOverlayGenerationId,
  writeJsonFileAtomic,
  type MtalkOverlayGenerationMeta,
  type MtalkOverlayRequest,
} from "@t3tools/shared/mtalk/overlay";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

function validateArchiveEntries(listing: string): void {
  for (const rawLine of listing.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    // `tar -tvzf` lines begin with mode bits: `l` = symlink, `h` = hardlink, `c`/`b`/`p` = special
    const kind = line[0];
    if (kind === "l" || kind === "h" || kind === "c" || kind === "b" || kind === "p") {
      throw new Error(`Overlay archive contains disallowed link or special entry: ${line}`);
    }
  }
}

function validateArchivePaths(pathListing: string): void {
  for (const rawLine of pathListing.split("\n")) {
    const entry = rawLine.trim();
    if (!entry) continue;
    if (entry.startsWith("/") || entry.startsWith("\\")) {
      throw new Error(`Overlay archive contains absolute path: ${entry}`);
    }
    const normalized = NodePath.posix.normalize(entry.replaceAll("\\", "/"));
    if (normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
      throw new Error(`Overlay archive contains path traversal entry: ${entry}`);
    }
  }
}

async function stripSourceMapsAndVerifyNoSymlinks(rootDir: string): Promise<void> {
  const walk = async (dir: string): Promise<void> => {
    const entries = await NodeFSP.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = NodePath.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Disallowed symlink inside overlay generation: ${fullPath}`);
      }
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".map")) {
        await NodeFSP.rm(fullPath, { force: true });
      }
    }
  };
  await walk(rootDir);
}

/**
 * Hardlinks hashed `client/assets/*` files from the currently active generation into the newly
 * staged generation so open browser/Electron tabs displaying the "UI updated — Reload" banner
 * keep loading their lazy chunks until the user reloads.
 */
async function preservePreviousHashedAssets(input: {
  readonly baseDir: string;
  readonly shellBuildId: string;
  readonly stagingDir: string;
}): Promise<void> {
  const currentLink = overlayCurrentLinkPath(input.baseDir, input.shellBuildId);
  let previousDir: string;
  try {
    previousDir = await NodeFSP.realpath(currentLink);
  } catch {
    return;
  }
  const prevAssetsDir = NodePath.join(previousDir, "client", "assets");
  const nextAssetsDir = NodePath.join(input.stagingDir, "client", "assets");
  if (!NodeFS.existsSync(prevAssetsDir) || !NodeFS.existsSync(nextAssetsDir)) return;

  const entries = await NodeFSP.readdir(prevAssetsDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    // Only carry forward hashed immutable bundles (`name-<8+ hash>.ext`), never unhashed entries.
    if (!/^.+-[\w-]{8,}\.[^/]+$/.test(entry.name)) continue;
    const dst = NodePath.join(nextAssetsDir, entry.name);
    if (NodeFS.existsSync(dst)) continue;
    const src = NodePath.join(prevAssetsDir, entry.name);
    await NodeFSP.link(src, dst).catch(() => NodeFSP.copyFile(src, dst).catch(() => undefined));
  }
}

async function copyDirectoryWithoutMaps(srcDir: string, dstDir: string): Promise<void> {
  await NodeFSP.mkdir(dstDir, { recursive: true, mode: 0o755 });
  const entries = await NodeFSP.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new Error(
        `Refusing symlink while staging local overlay: ${NodePath.join(srcDir, entry.name)}`,
      );
    }
    const src = NodePath.join(srcDir, entry.name);
    const dst = NodePath.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirectoryWithoutMaps(src, dst);
    } else if (entry.isFile() && !entry.name.endsWith(".map")) {
      await NodeFSP.copyFile(src, dst);
    }
  }
}

async function finalizeStagedGeneration(input: {
  readonly baseDir: string;
  readonly shellBuildId: string;
  readonly stagingDir: string;
  readonly finalDir: string;
  readonly meta: MtalkOverlayGenerationMeta;
}): Promise<{ readonly generationDir: string; readonly request: MtalkOverlayRequest }> {
  const { baseDir, shellBuildId, stagingDir, finalDir, meta } = input;
  const entryPath = NodePath.join(stagingDir, "bin.mjs");
  const clientIndex = NodePath.join(stagingDir, "client", "index.html");
  if (!NodeFS.existsSync(entryPath) || !NodeFS.existsSync(clientIndex)) {
    throw new Error("Staged app-code overlay is missing bin.mjs or client/index.html.");
  }

  await preservePreviousHashedAssets({ baseDir, shellBuildId, stagingDir });
  await writeJsonFileAtomic(NodePath.join(stagingDir, MTALK_OVERLAY_META_FILE), meta);

  await NodeFSP.rm(finalDir, { recursive: true, force: true });
  await NodeFSP.rename(stagingDir, finalDir);

  const request: MtalkOverlayRequest = {
    schemaVersion: 1,
    requestId: `req-${Date.now()}-${NodeCrypto.randomBytes(4).toString("hex")}`,
    action: "activate",
    generationId: meta.generationId,
    releaseTag: meta.releaseTag,
    requestedAt: new Date().toISOString(),
  };
  await writeJsonFileAtomic(overlayRequestPath(baseDir, shellBuildId), request);
  return { generationDir: finalDir, request };
}

export async function stageOverlayFromTarball(input: {
  readonly baseDir: string;
  readonly shellBuildId: string;
  readonly tarballPath: string;
  readonly meta: Omit<MtalkOverlayGenerationMeta, "schemaVersion" | "generationId">;
}): Promise<{
  readonly generationId: string;
  readonly generationDir: string;
  readonly request: MtalkOverlayRequest;
}> {
  const generationId = sanitizeOverlayGenerationId(
    `${input.meta.releaseTag}-${input.meta.appCodeBuildId.slice(0, 12)}`,
  );
  const shellRoot = overlayShellRoot(input.baseDir, input.shellBuildId);
  await NodeFSP.mkdir(shellRoot, { recursive: true, mode: 0o700 });
  const finalDir = overlayGenerationDir(input.baseDir, input.shellBuildId, generationId);
  const stagingDir = `${finalDir}.staging-${NodeCrypto.randomBytes(4).toString("hex")}`;
  await NodeFSP.mkdir(stagingDir, { recursive: true, mode: 0o755 });

  try {
    const [{ stdout: verboseList }, { stdout: pathList }] = await Promise.all([
      execFileAsync("/usr/bin/tar", ["-tvzf", input.tarballPath], { maxBuffer: 64 * 1024 * 1024 }),
      execFileAsync("/usr/bin/tar", ["-tzf", input.tarballPath], { maxBuffer: 64 * 1024 * 1024 }),
    ]);
    validateArchiveEntries(verboseList);
    validateArchivePaths(pathList);

    await execFileAsync("/usr/bin/tar", ["-xzf", input.tarballPath, "-C", stagingDir], {
      maxBuffer: 16 * 1024 * 1024,
    });
    await stripSourceMapsAndVerifyNoSymlinks(stagingDir);

    const fullMeta: MtalkOverlayGenerationMeta = {
      schemaVersion: 1,
      generationId,
      ...input.meta,
    };
    const result = await finalizeStagedGeneration({
      baseDir: input.baseDir,
      shellBuildId: input.shellBuildId,
      stagingDir,
      finalDir,
      meta: fullMeta,
    });
    return { generationId, ...result };
  } catch (error) {
    await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function stageOverlayFromDirectory(input: {
  readonly baseDir: string;
  readonly shellBuildId: string;
  readonly sourceDir: string;
  readonly meta: Omit<MtalkOverlayGenerationMeta, "schemaVersion" | "generationId">;
}): Promise<{
  readonly generationId: string;
  readonly generationDir: string;
  readonly request: MtalkOverlayRequest;
}> {
  const generationId = sanitizeOverlayGenerationId(
    `${input.meta.releaseTag}-${input.meta.appCodeBuildId.slice(0, 12)}`,
  );
  const shellRoot = overlayShellRoot(input.baseDir, input.shellBuildId);
  await NodeFSP.mkdir(shellRoot, { recursive: true, mode: 0o700 });
  const finalDir = overlayGenerationDir(input.baseDir, input.shellBuildId, generationId);
  const stagingDir = `${finalDir}.staging-${NodeCrypto.randomBytes(4).toString("hex")}`;

  try {
    await copyDirectoryWithoutMaps(input.sourceDir, stagingDir);
    const fullMeta: MtalkOverlayGenerationMeta = {
      schemaVersion: 1,
      generationId,
      ...input.meta,
    };
    const result = await finalizeStagedGeneration({
      baseDir: input.baseDir,
      shellBuildId: input.shellBuildId,
      stagingDir,
      finalDir,
      meta: fullMeta,
    });
    return { generationId, ...result };
  } catch (error) {
    await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
