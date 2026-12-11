// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous lstat/walk for safe scratch archive packing without following symlinks.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Path containment checks for scratch archive extraction.
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

export const MAX_HANDOFF_SCRATCH_BYTES = 50 * 1024 * 1024;
export const MAX_HANDOFF_SCRATCH_FILES = 5_000;

const ARCHIVE_MAGIC = Buffer.from("MTSCR1\0\0", "ascii");
const MAX_INFLATED_BYTES = MAX_HANDOFF_SCRATCH_BYTES + 4 * 1024 * 1024;
const SKIPPED_DIR_NAMES = new Set([".git", "node_modules"]);

export interface ScratchSkipSummary {
  readonly gitRepo: boolean;
  readonly nodeModules: boolean;
  readonly symlinks: boolean;
  readonly specialFiles: boolean;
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
  oversized: boolean;
} {
  return {
    gitRepo: false,
    nodeModules: false,
    symlinks: false,
    specialFiles: false,
    oversized: false,
  };
}

function collectScratchFiles(rootDir: string): {
  readonly files: ReadonlyArray<CollectedFile>;
  readonly totalBytes: number;
  readonly skipped: ScratchSkipSummary;
} {
  const skipped = emptySkipped();
  const files: Array<CollectedFile> = [];
  let totalBytes = 0;

  let rootStat: NodeFS.Stats;
  try {
    rootStat = NodeFS.lstatSync(rootDir);
  } catch {
    return { files, totalBytes, skipped };
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return { files, totalBytes, skipped };
  }

  const walk = (dirPath: string, relPrefix: string) => {
    let entries: ReadonlyArray<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
    } catch {
      return;
    }

    for (const entry of entries) {
      const name = entry.name;
      if (name === ".git") {
        skipped.gitRepo = true;
        continue;
      }
      if (name === "node_modules") {
        skipped.nodeModules = true;
        continue;
      }
      const fullPath = NodePath.join(dirPath, name);
      const relPosix = relPrefix === "" ? name : `${relPrefix}/${name}`;
      let stat: NodeFS.Stats;
      try {
        stat = NodeFS.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) {
        skipped.symlinks = true;
        continue;
      }
      if (stat.isDirectory()) {
        walk(fullPath, relPosix);
        continue;
      }
      if (!stat.isFile()) {
        skipped.specialFiles = true;
        continue;
      }
      if (
        files.length >= MAX_HANDOFF_SCRATCH_FILES ||
        totalBytes + stat.size > MAX_HANDOFF_SCRATCH_BYTES
      ) {
        skipped.oversized = true;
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

  walk(rootDir, "");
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
  if (skipped.oversized) parts.push("files past the 50 MiB scratch limit");
  if (parts.length === 0) return undefined;
  const where = sourceLabel ? `on ${sourceLabel}` : "on this machine";
  return `Some scratch items will stay ${where}: ${parts.join(", ")}.`;
}

export function inspectScratchFolder(cwd: string): {
  readonly skipped: ScratchSkipSummary;
  readonly notice: string | undefined;
} {
  const { skipped } = collectScratchFiles(cwd);
  return { skipped, notice: formatScratchSkipNotice(skipped) };
}

export function packScratchFolder(cwd: string, outPath: string): ScratchPackResult {
  const { files, skipped } = collectScratchFiles(cwd);
  if (files.length === 0) {
    return { archivePath: null, fileCount: 0, totalBytes: 0, skipped };
  }

  const mutableSkipped = { ...skipped };
  const chunks: Array<Buffer> = [];
  const header = Buffer.alloc(12);
  ARCHIVE_MAGIC.copy(header, 0);
  chunks.push(header);

  let packedCount = 0;
  let packedBytes = 0;

  for (const file of files) {
    let content: Buffer;
    try {
      content = NodeFS.readFileSync(file.fullPath);
    } catch {
      continue;
    }
    if (
      packedCount >= MAX_HANDOFF_SCRATCH_FILES ||
      packedBytes + content.byteLength > MAX_HANDOFF_SCRATCH_BYTES
    ) {
      mutableSkipped.oversized = true;
      continue;
    }
    const pathBuf = Buffer.from(file.relPosix, "utf8");
    const entryHeader = Buffer.alloc(9);
    entryHeader.writeUInt32BE(pathBuf.byteLength, 0);
    entryHeader.writeUInt8(file.executable ? 1 : 0, 4);
    entryHeader.writeUInt32BE(content.byteLength, 5);
    chunks.push(entryHeader, pathBuf, content);
    packedCount += 1;
    packedBytes += content.byteLength;
  }

  if (packedCount === 0) {
    return { archivePath: null, fileCount: 0, totalBytes: 0, skipped: mutableSkipped };
  }

  header.writeUInt32BE(packedCount, 8);
  const compressed = NodeZlib.gzipSync(Buffer.concat(chunks), { level: 6 });
  if (compressed.byteLength > MAX_HANDOFF_SCRATCH_BYTES) {
    throw new Error("Scratch files exceed the 50 MiB handoff upload limit.");
  }
  NodeFS.writeFileSync(outPath, compressed);
  return {
    archivePath: outPath,
    fileCount: packedCount,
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
      SKIPPED_DIR_NAMES.has(segment)
    ) {
      throw new Error("Scratch archive contains a disallowed path segment.");
    }
  }
  return segments;
}

export function unpackScratchFolder(archivePath: string, targetDir: string): number {
  const compressed = NodeFS.readFileSync(archivePath);
  if (compressed.byteLength > MAX_HANDOFF_SCRATCH_BYTES) {
    throw new Error("Scratch archive exceeds the 50 MiB limit.");
  }
  const raw = NodeZlib.gunzipSync(compressed, { maxOutputLength: MAX_INFLATED_BYTES });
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

    NodeFS.mkdirSync(NodePath.dirname(destination), { recursive: true });
    NodeFS.writeFileSync(destination, content, { mode: executable ? 0o755 : 0o644 });
  }

  if (offset !== raw.byteLength) {
    throw new Error("Scratch archive has trailing bytes.");
  }
  return count;
}
