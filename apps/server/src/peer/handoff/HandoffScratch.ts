// oxlint-disable-next-line effecttsgo/node-builtin-import -- Async fs/promises + O_NOFOLLOW for safe scratch archive packing without following symlinks.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Async fs/promises for non-blocking scratch archive packing and extraction.
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Path containment checks for scratch archive extraction.
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

const MAX_HANDOFF_SCRATCH_BYTES = 50 * 1024 * 1024;
const MAX_HANDOFF_SCRATCH_FILES = 5_000;
const MAX_HANDOFF_SCRATCH_VISITED = 20_000;

const ARCHIVE_MAGIC = Buffer.from("MTSCR1\0\0", "ascii");
const MAX_INFLATED_BYTES = MAX_HANDOFF_SCRATCH_BYTES + 4 * 1024 * 1024;
const HFS_IGNORABLE_RE = /(?:\u200c|\u200d|\u200e|\u200f|[\u202a-\u202e]|[\u206a-\u206f]|\ufeff)/g;
const GIT_SHORT_NAME_RE = /^git~\d+$/;

const gzipAsync = NodeUtil.promisify(NodeZlib.gzip);
const gunzipAsync = NodeUtil.promisify(NodeZlib.gunzip);

export interface ScratchSkipSummary {
  readonly gitRepo: boolean;
  readonly nodeModules: boolean;
  readonly symlinks: boolean;
  readonly specialFiles: boolean;
  readonly unreadable: boolean;
  readonly oversized: boolean;
}

export interface ScratchPackResult {
  readonly archivePath: string | null;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly skipped: ScratchSkipSummary;
}

interface CollectedFile {
  readonly relPosix: string;
  readonly fullPath: string;
  readonly size: number;
  readonly executable: boolean;
}

function emptySkipped(): {
  gitRepo: boolean;
  nodeModules: boolean;
  symlinks: boolean;
  specialFiles: boolean;
  unreadable: boolean;
  oversized: boolean;
} {
  return {
    gitRepo: false,
    nodeModules: false,
    symlinks: false,
    specialFiles: false,
    unreadable: false,
    oversized: false,
  };
}

/**
 * Normalizes a path segment the way Git's protectHFS / protectNTFS checks do so
 * case-insensitive and trailing-dot/space aliases (`.GIT`, `.git.`, `git~1`) cannot slip past.
 */
function normalizeSegment(segment: string): string {
  return segment
    .replace(HFS_IGNORABLE_RE, "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[. ]+$/g, "");
}

function isGitMetaSegment(segment: string): boolean {
  const normalized = normalizeSegment(segment);
  return normalized === ".git" || GIT_SHORT_NAME_RE.test(normalized);
}

function isNodeModulesSegment(segment: string): boolean {
  return normalizeSegment(segment) === "node_modules";
}

async function collectScratchFiles(
  rootDir: string,
  maxBytes = MAX_HANDOFF_SCRATCH_BYTES,
): Promise<{
  readonly files: ReadonlyArray<CollectedFile>;
  readonly totalBytes: number;
  readonly skipped: ScratchSkipSummary;
}> {
  const skipped = emptySkipped();
  const files: Array<CollectedFile> = [];
  let totalBytes = 0;
  let visited = 0;
  let stopWalking = false;

  let rootStat: NodeFS.Stats;
  try {
    rootStat = await NodeFSP.lstat(rootDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") skipped.unreadable = true;
    return { files, totalBytes, skipped };
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return { files, totalBytes, skipped };
  }

  const walk = async (dirPath: string, relPrefix: string): Promise<void> => {
    if (stopWalking) return;
    let entries: ReadonlyArray<NodeFS.Dirent>;
    try {
      entries = (await NodeFSP.readdir(dirPath, { withFileTypes: true })).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
    } catch {
      skipped.unreadable = true;
      return;
    }

    for (const entry of entries) {
      if (stopWalking) return;
      visited += 1;
      if (visited > MAX_HANDOFF_SCRATCH_VISITED) {
        skipped.oversized = true;
        stopWalking = true;
        return;
      }
      const name = entry.name;
      if (isGitMetaSegment(name)) {
        skipped.gitRepo = true;
        continue;
      }
      if (isNodeModulesSegment(name)) {
        skipped.nodeModules = true;
        continue;
      }
      if (name.includes("\\") || name.includes("\0")) {
        skipped.specialFiles = true;
        continue;
      }
      const fullPath = NodePath.join(dirPath, name);
      const relPosix = relPrefix === "" ? name : `${relPrefix}/${name}`;
      let stat: NodeFS.Stats;
      try {
        stat = await NodeFSP.lstat(fullPath);
      } catch {
        skipped.unreadable = true;
        continue;
      }
      if (stat.isSymbolicLink()) {
        skipped.symlinks = true;
        continue;
      }
      if (stat.isDirectory()) {
        await walk(fullPath, relPosix);
        continue;
      }
      if (!stat.isFile()) {
        skipped.specialFiles = true;
        continue;
      }
      if (files.length >= MAX_HANDOFF_SCRATCH_FILES || totalBytes + stat.size > maxBytes) {
        skipped.oversized = true;
        if (files.length >= MAX_HANDOFF_SCRATCH_FILES || totalBytes >= maxBytes) {
          stopWalking = true;
          return;
        }
        continue;
      }
      totalBytes += stat.size;
      files.push({
        relPosix,
        fullPath,
        size: stat.size,
        executable: (stat.mode & 0o111) !== 0,
      });
    }
  };

  await walk(rootDir, "");
  return { files, totalBytes, skipped };
}

export function formatScratchSkipNotice(
  skipped: ScratchSkipSummary,
  sourceLabel?: string,
): string | undefined {
  const parts: Array<string> = [];
  if (skipped.gitRepo) {
    parts.push("its .git repository (use Turn into project to move it as a Git repo)");
  }
  if (skipped.nodeModules) parts.push("node_modules");
  if (skipped.symlinks) parts.push("symlinks");
  if (skipped.specialFiles) parts.push("special files");
  if (skipped.unreadable) parts.push("unreadable files");
  if (skipped.oversized) parts.push("files past the 50 MiB scratch limit");
  if (parts.length === 0) return undefined;
  const where = sourceLabel ? `on ${sourceLabel}` : "on this machine";
  return `Some scratch items will stay ${where}: ${parts.join(", ")}.`;
}

export async function inspectScratchFolder(cwd: string): Promise<{
  readonly skipped: ScratchSkipSummary;
  readonly notice: string | undefined;
}> {
  const { skipped } = await collectScratchFiles(cwd);
  return { skipped, notice: formatScratchSkipNotice(skipped) };
}

interface PackedEntry {
  readonly entryHeader: Buffer;
  readonly pathBuf: Buffer;
  readonly content: Buffer;
  readonly bytes: number;
}

async function compressEntries(entries: ReadonlyArray<PackedEntry>): Promise<Buffer> {
  const header = Buffer.alloc(12);
  ARCHIVE_MAGIC.copy(header, 0);
  header.writeUInt32BE(entries.length, 8);
  const chunks: Array<Buffer> = [header];
  for (const entry of entries) {
    chunks.push(entry.entryHeader, entry.pathBuf, entry.content);
  }
  return await gzipAsync(Buffer.concat(chunks), { level: 6 });
}

export async function packScratchFolder(
  cwd: string,
  outPath: string,
  maxBytes = MAX_HANDOFF_SCRATCH_BYTES,
): Promise<ScratchPackResult> {
  const { files, skipped } = await collectScratchFiles(cwd, maxBytes);
  if (files.length === 0) {
    return { archivePath: null, fileCount: 0, totalBytes: 0, skipped };
  }

  const mutableSkipped = { ...skipped };
  const packed: Array<PackedEntry> = [];
  let packedBytes = 0;
  const openFlags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);

  for (const file of files) {
    let content: Buffer;
    let fh: NodeFSP.FileHandle | undefined;
    try {
      fh = await NodeFSP.open(file.fullPath, openFlags);
      const st = await fh.stat();
      if (!st.isFile()) {
        mutableSkipped.specialFiles = true;
        continue;
      }
      if (packed.length >= MAX_HANDOFF_SCRATCH_FILES || packedBytes + st.size > maxBytes) {
        mutableSkipped.oversized = true;
        continue;
      }
      content = await fh.readFile();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ELOOP") {
        mutableSkipped.symlinks = true;
      } else {
        mutableSkipped.unreadable = true;
      }
      continue;
    } finally {
      await fh?.close().catch(() => undefined);
    }

    if (packed.length >= MAX_HANDOFF_SCRATCH_FILES || packedBytes + content.byteLength > maxBytes) {
      mutableSkipped.oversized = true;
      continue;
    }
    const pathBuf = Buffer.from(file.relPosix, "utf8");
    const entryHeader = Buffer.alloc(9);
    entryHeader.writeUInt32BE(pathBuf.byteLength, 0);
    entryHeader.writeUInt8(file.executable ? 1 : 0, 4);
    entryHeader.writeUInt32BE(content.byteLength, 5);
    packed.push({ entryHeader, pathBuf, content, bytes: content.byteLength });
    packedBytes += content.byteLength;
  }

  if (packed.length === 0) {
    return { archivePath: null, fileCount: 0, totalBytes: 0, skipped: mutableSkipped };
  }

  // Binary-search the longest fitting prefix if gzip/framing overhead pushes incompressible data past maxBytes.
  let compressed = await compressEntries(packed);
  let keptCount = packed.length;
  if (compressed.byteLength > maxBytes) {
    mutableSkipped.oversized = true;
    let lo = 0;
    let hi = packed.length - 1;
    let bestCount = 0;
    let bestCompressed: Buffer | null = null;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (mid === 0) {
        lo = 1;
        continue;
      }
      const candidate = await compressEntries(packed.slice(0, mid));
      if (candidate.byteLength <= maxBytes) {
        bestCount = mid;
        bestCompressed = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (bestCount === 0 || bestCompressed === null) {
      return { archivePath: null, fileCount: 0, totalBytes: 0, skipped: mutableSkipped };
    }
    keptCount = bestCount;
    compressed = bestCompressed;
    packedBytes = packed.slice(0, keptCount).reduce((sum, entry) => sum + entry.bytes, 0);
  }

  await NodeFSP.writeFile(outPath, compressed);
  return {
    archivePath: outPath,
    fileCount: keptCount,
    totalBytes: packedBytes,
    skipped: mutableSkipped,
  };
}

function validateRelativePath(relPosix: string): ReadonlyArray<string> {
  if (
    relPosix.length === 0 ||
    relPosix.startsWith("/") ||
    relPosix.includes("\\") ||
    relPosix.includes("\0")
  ) {
    throw new Error("Scratch archive contains an unsafe file path.");
  }
  const segments = relPosix.split("/");
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      isGitMetaSegment(segment) ||
      isNodeModulesSegment(segment)
    ) {
      throw new Error("Scratch archive contains a disallowed path segment.");
    }
  }
  return segments;
}

export async function unpackScratchFolder(archivePath: string, targetDir: string): Promise<number> {
  const compressed = await NodeFSP.readFile(archivePath);
  if (compressed.byteLength > MAX_HANDOFF_SCRATCH_BYTES) {
    throw new Error("Scratch archive exceeds the 50 MiB limit.");
  }
  const raw = await gunzipAsync(compressed, { maxOutputLength: MAX_INFLATED_BYTES });
  if (raw.byteLength < 12 || !raw.subarray(0, 8).equals(ARCHIVE_MAGIC)) {
    throw new Error("Scratch archive is invalid.");
  }
  const count = raw.readUInt32BE(8);
  if (count > MAX_HANDOFF_SCRATCH_FILES) {
    throw new Error("Scratch archive contains too many files.");
  }

  const resolvedRoot = NodePath.resolve(targetDir);
  const rootPrefix = resolvedRoot.endsWith(NodePath.sep)
    ? resolvedRoot
    : `${resolvedRoot}${NodePath.sep}`;

  let offset = 12;
  let totalBytes = 0;

  for (let i = 0; i < count; i += 1) {
    if (offset + 9 > raw.byteLength) {
      throw new Error("Scratch archive is truncated.");
    }
    const pathLen = raw.readUInt32BE(offset);
    const executable = raw.readUInt8(offset + 4) === 1;
    const contentLen = raw.readUInt32BE(offset + 5);
    offset += 9;

    if (offset + pathLen + contentLen > raw.byteLength) {
      throw new Error("Scratch archive entry is truncated.");
    }
    const relPosix = raw.subarray(offset, offset + pathLen).toString("utf8");
    offset += pathLen;
    const content = raw.subarray(offset, offset + contentLen);
    offset += contentLen;

    totalBytes += contentLen;
    if (totalBytes > MAX_HANDOFF_SCRATCH_BYTES) {
      throw new Error("Scratch archive exceeds the 50 MiB unpacked limit.");
    }

    const segments = validateRelativePath(relPosix);
    const destination = NodePath.resolve(resolvedRoot, ...segments);
    if (!destination.startsWith(rootPrefix)) {
      throw new Error("Scratch archive entry escapes the scratch folder.");
    }

    await NodeFSP.mkdir(NodePath.dirname(destination), { recursive: true });
    await NodeFSP.writeFile(destination, content, { mode: executable ? 0o755 : 0o644 });
  }

  if (offset !== raw.byteLength) {
    throw new Error("Scratch archive has trailing bytes.");
  }
  return count;
}
