// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Standalone Node archive extraction and atomic generation staging helper.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  MTALK_OVERLAY_META_FILE,
  overlayBaseGenerationId,
  overlayCurrentLinkPath,
  overlayGenerationDir,
  overlayRequestPath,
  overlayShellRoot,
  readJsonFile,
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

const HASHED_ASSET_PATTERN = /^.+-[\w-]{8,}\.[^/]+$/;

async function listOwnHashedAssets(stagingDir: string): Promise<ReadonlyArray<string>> {
  const assetsDir = NodePath.join(stagingDir, "client", "assets");
  if (!NodeFS.existsSync(assetsDir)) return [];
  const entries = await NodeFSP.readdir(assetsDir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile() && HASHED_ASSET_PATTERN.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Hardlinks ONLY the immediate predecessor's own hashed `client/assets/*` files into the newly
 * staged generation so open tabs displaying the "UI updated — Reload" banner keep loading their
 * lazy chunks without accumulating historical assets transitively across generations.
 */
async function preservePreviousHashedAssets(input: {
  readonly baseDir: string;
  readonly shellBuildId: string;
  readonly stagingDir: string;
  readonly bundledClientDir?: string;
}): Promise<void> {
  const currentLink = overlayCurrentLinkPath(input.baseDir, input.shellBuildId);
  let prevAssetsDir: string | null = null;
  let previousMeta: MtalkOverlayGenerationMeta | null = null;
  let preferHardlink = true;
  try {
    const previousDir = await NodeFSP.realpath(currentLink);
    prevAssetsDir = NodePath.join(previousDir, "client", "assets");
    previousMeta = await readJsonFile<MtalkOverlayGenerationMeta>(
      NodePath.join(previousDir, MTALK_OVERLAY_META_FILE),
    );
  } catch {
    if (input.bundledClientDir) {
      prevAssetsDir = NodePath.join(input.bundledClientDir, "assets");
      preferHardlink = false;
    }
  }
  const nextAssetsDir = NodePath.join(input.stagingDir, "client", "assets");
  if (!prevAssetsDir || !NodeFS.existsSync(prevAssetsDir) || !NodeFS.existsSync(nextAssetsDir)) {
    return;
  }

  const allowedPrevious =
    previousMeta?.ownAssets && previousMeta.ownAssets.length > 0
      ? new Set(previousMeta.ownAssets)
      : null;

  const entries = await NodeFSP.readdir(prevAssetsDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!HASHED_ASSET_PATTERN.test(entry.name)) continue;
    if (allowedPrevious && !allowedPrevious.has(entry.name)) continue;
    const dst = NodePath.join(nextAssetsDir, entry.name);
    if (NodeFS.existsSync(dst)) continue;
    const src = NodePath.join(prevAssetsDir, entry.name);
    if (preferHardlink) {
      await NodeFSP.link(src, dst).catch(() => NodeFSP.copyFile(src, dst).catch(() => undefined));
    } else {
      // Avoid `fs.promises.copyFile` on `app.asar`: Electron's asar wrapper calls synchronous
      // `copyFileOut` into `os.tmpdir()` and leaks those temp files.
      await NodeFSP.readFile(src)
        .then((bytes) => NodeFSP.writeFile(dst, bytes))
        .catch(() => undefined);
    }
  }
}

function pickUniqueGenerationId(input: {
  readonly baseDir: string;
  readonly shellBuildId: string;
  readonly baseGenerationId: string;
  readonly forceSuffix: boolean;
}): string {
  const firstCandidate = input.forceSuffix
    ? sanitizeOverlayGenerationId(
        `${input.baseGenerationId.slice(0, 88)}-${NodeCrypto.randomBytes(3).toString("hex")}`,
      )
    : input.baseGenerationId;
  if (!NodeFS.existsSync(overlayGenerationDir(input.baseDir, input.shellBuildId, firstCandidate))) {
    return firstCandidate;
  }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const suffixed = sanitizeOverlayGenerationId(
      `${input.baseGenerationId.slice(0, 88)}-${NodeCrypto.randomBytes(3).toString("hex")}`,
    );
    if (!NodeFS.existsSync(overlayGenerationDir(input.baseDir, input.shellBuildId, suffixed))) {
      return suffixed;
    }
  }
  return sanitizeOverlayGenerationId(
    `${input.baseGenerationId.slice(0, 80)}-${NodeCrypto.randomBytes(6).toString("hex")}`,
  );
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
  readonly baseGenerationId: string;
  readonly meta: Omit<MtalkOverlayGenerationMeta, "schemaVersion" | "generationId">;
  readonly force?: boolean;
  readonly bundledClientDir?: string;
}): Promise<{
  readonly generationId: string;
  readonly generationDir: string;
  readonly request: MtalkOverlayRequest;
}> {
  const { baseDir, shellBuildId, stagingDir, baseGenerationId, meta } = input;
  const entryPath = NodePath.join(stagingDir, "bin.mjs");
  const clientIndex = NodePath.join(stagingDir, "client", "index.html");
  if (!NodeFS.existsSync(entryPath) || !NodeFS.existsSync(clientIndex)) {
    throw new Error("Staged app-code overlay is missing bin.mjs or client/index.html.");
  }

  const ownAssets = await listOwnHashedAssets(stagingDir);
  await preservePreviousHashedAssets({
    baseDir,
    shellBuildId,
    stagingDir,
    ...(input.bundledClientDir ? { bundledClientDir: input.bundledClientDir } : {}),
  });

  // Generations are immutable append-only directories: never delete an existing or live `finalDir`
  // during staging. If a concurrent stager or active generation already owns `baseGenerationId`,
  // allocate a unique suffix and rename atomically into the unoccupied directory path.
  let generationId = pickUniqueGenerationId({
    baseDir,
    shellBuildId,
    baseGenerationId,
    forceSuffix: false,
  });
  let finalDir = overlayGenerationDir(baseDir, shellBuildId, generationId);
  let renamed = false;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    await writeJsonFileAtomic(NodePath.join(stagingDir, MTALK_OVERLAY_META_FILE), {
      schemaVersion: 1,
      generationId,
      ...meta,
      ownAssets,
    } satisfies MtalkOverlayGenerationMeta);

    if (NodeFS.existsSync(finalDir)) {
      generationId = pickUniqueGenerationId({
        baseDir,
        shellBuildId,
        baseGenerationId,
        forceSuffix: true,
      });
      finalDir = overlayGenerationDir(baseDir, shellBuildId, generationId);
      continue;
    }

    try {
      await NodeFSP.rename(stagingDir, finalDir);
      renamed = true;
      break;
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? (error as { code?: unknown }).code
          : undefined;
      if ((code === "EEXIST" || code === "ENOTEMPTY" || code === "EISDIR") && attempt < 4) {
        generationId = pickUniqueGenerationId({
          baseDir,
          shellBuildId,
          baseGenerationId,
          forceSuffix: true,
        });
        finalDir = overlayGenerationDir(baseDir, shellBuildId, generationId);
        continue;
      }
      throw error;
    }
  }

  if (!renamed) {
    throw new Error(`Could not allocate a unique generation directory for ${baseGenerationId}.`);
  }

  const request: MtalkOverlayRequest = {
    schemaVersion: 1,
    requestId: `req-${Date.now()}-${NodeCrypto.randomBytes(4).toString("hex")}`,
    action: "activate",
    generationId,
    releaseTag: meta.releaseTag,
    ...(input.force ? { force: true } : {}),
    requestedAt: new Date().toISOString(),
  };
  await writeJsonFileAtomic(overlayRequestPath(baseDir, shellBuildId), request);
  return { generationId, generationDir: finalDir, request };
}

export async function stageOverlayFromTarball(input: {
  readonly baseDir: string;
  readonly shellBuildId: string;
  readonly tarballPath: string;
  readonly force?: boolean;
  readonly bundledClientDir?: string;
  readonly meta: Omit<MtalkOverlayGenerationMeta, "schemaVersion" | "generationId">;
}): Promise<{
  readonly generationId: string;
  readonly generationDir: string;
  readonly request: MtalkOverlayRequest;
}> {
  const baseGenerationId = overlayBaseGenerationId(input.meta);
  const shellRoot = overlayShellRoot(input.baseDir, input.shellBuildId);
  await NodeFSP.mkdir(shellRoot, { recursive: true, mode: 0o700 });
  const stagingDir = `${overlayGenerationDir(input.baseDir, input.shellBuildId, baseGenerationId)}.staging-${NodeCrypto.randomBytes(4).toString("hex")}`;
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

    return await finalizeStagedGeneration({
      baseDir: input.baseDir,
      shellBuildId: input.shellBuildId,
      stagingDir,
      baseGenerationId,
      meta: input.meta,
      ...(input.force ? { force: true } : {}),
      ...(input.bundledClientDir ? { bundledClientDir: input.bundledClientDir } : {}),
    });
  } catch (error) {
    await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function stageOverlayFromDirectory(input: {
  readonly baseDir: string;
  readonly shellBuildId: string;
  readonly sourceDir: string;
  readonly force?: boolean;
  readonly bundledClientDir?: string;
  readonly meta: Omit<MtalkOverlayGenerationMeta, "schemaVersion" | "generationId">;
}): Promise<{
  readonly generationId: string;
  readonly generationDir: string;
  readonly request: MtalkOverlayRequest;
}> {
  const baseGenerationId = overlayBaseGenerationId(input.meta);
  const shellRoot = overlayShellRoot(input.baseDir, input.shellBuildId);
  await NodeFSP.mkdir(shellRoot, { recursive: true, mode: 0o700 });
  const stagingDir = `${overlayGenerationDir(input.baseDir, input.shellBuildId, baseGenerationId)}.staging-${NodeCrypto.randomBytes(4).toString("hex")}`;

  try {
    await copyDirectoryWithoutMaps(input.sourceDir, stagingDir);
    return await finalizeStagedGeneration({
      baseDir: input.baseDir,
      shellBuildId: input.shellBuildId,
      stagingDir,
      baseGenerationId,
      meta: input.meta,
      ...(input.force ? { force: true } : {}),
      ...(input.bundledClientDir ? { bundledClientDir: input.bundledClientDir } : {}),
    });
  } catch (error) {
    await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
