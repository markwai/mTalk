// oxlint-disable effecttsgo/node-builtin-import -- Thin Node wrapper delegating to serviceLauncher's sync/async filesystem backup primitives.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  isValidOverlayTrialId,
  MTALK_TRIAL_DB_FILES,
  overlayDbBackupRoot,
  readJsonFile,
  resolveTrialDatabasePaths,
  writeJsonFileAtomic,
} from "@t3tools/shared/mtalk/overlay";

import {
  backupDatabaseOnce,
  databaseBackupBlocker,
  databaseRestorePending,
  discardDatabaseBackup,
  restoreDatabaseBackup,
} from "../../serviceLauncher.ts";

interface TrialBackupManifest {
  readonly schemaVersion: 1;
  readonly trialId: string;
  readonly existingDatabases: ReadonlyArray<string>;
}

const ALLOWED_TRIAL_DB_SET = new Set<string>(MTALK_TRIAL_DB_FILES);

function assertValidTrialId(trialId: string): void {
  if (!isValidOverlayTrialId(trialId)) {
    throw new Error(`Invalid overlay trialId: ${trialId}`);
  }
}

function parseTrialBackupManifest(
  raw: unknown,
  expectedTrialId: string,
): ReadonlySet<string> | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Partial<TrialBackupManifest>;
  if (
    record.schemaVersion !== 1 ||
    record.trialId !== expectedTrialId ||
    !Array.isArray(record.existingDatabases)
  ) {
    return null;
  }
  const existing = new Set<string>();
  for (const name of record.existingDatabases) {
    if (typeof name !== "string" || !ALLOWED_TRIAL_DB_SET.has(name)) {
      return null;
    }
    existing.add(name);
  }
  return existing;
}

function perDatabaseBaseDir(baseDir: string, shellBuildId: string, dbName: string): string {
  return NodePath.join(overlayDbBackupRoot(baseDir, shellBuildId), dbName);
}

function backupManifestPath(baseDir: string, shellBuildId: string, trialId: string): string {
  return NodePath.join(overlayDbBackupRoot(baseDir, shellBuildId), `manifest-${trialId}.json`);
}

function makePending(trialId: string, dbPath: string) {
  return {
    id: trialId,
    fromVersion: "overlay",
    targetVersion: "overlay",
    dbPath,
    status: "pending" as const,
  };
}

/**
 * Checks whether all existing live SQLite databases can safely be backed up without filling disk.
 */
export async function overlayDatabaseBackupBlocker(
  baseDir: string,
  shellBuildId: string,
): Promise<string | undefined> {
  const databases = resolveTrialDatabasePaths(baseDir);
  for (const db of databases) {
    if (!NodeFS.existsSync(db.dbPath)) continue;
    const dbBase = perDatabaseBaseDir(baseDir, shellBuildId, db.name);
    const blocker = await databaseBackupBlocker(dbBase, db.dbPath);
    if (blocker) return `${db.name}: ${blocker}`;
  }
  return undefined;
}

/**
 * Snapshots all existing live SQLite databases (main, -wal, -shm) after the old server exits.
 * Cleans up partial snapshots if any database fails so no orphaned backups remain on disk.
 */
export async function backupOverlayDatabasesOnce(
  baseDir: string,
  shellBuildId: string,
  trialId: string,
  signal: AbortSignal = new AbortController().signal,
): Promise<void> {
  assertValidTrialId(trialId);
  const databases = resolveTrialDatabasePaths(baseDir);
  const existingDatabases = databases
    .filter((db) => NodeFS.existsSync(db.dbPath))
    .map((db) => db.name);
  await writeJsonFileAtomic(backupManifestPath(baseDir, shellBuildId, trialId), {
    schemaVersion: 1,
    trialId,
    existingDatabases,
  } satisfies TrialBackupManifest);
  try {
    for (const db of databases) {
      if (!existingDatabases.includes(db.name)) continue;
      const dbBase = perDatabaseBaseDir(baseDir, shellBuildId, db.name);
      await NodeFSP.mkdir(dbBase, { recursive: true, mode: 0o700 });
      await backupDatabaseOnce(dbBase, makePending(trialId, db.dbPath), signal);
    }
  } catch (error) {
    await discardOverlayDatabases(baseDir, shellBuildId, trialId).catch(() => undefined);
    throw error;
  }
}

/**
 * Returns true if any database has an unfinished restore marker from an interrupted recovery.
 */
export async function overlayDatabaseRestorePending(
  baseDir: string,
  shellBuildId: string,
  trialId: string,
): Promise<boolean> {
  assertValidTrialId(trialId);
  const databases = resolveTrialDatabasePaths(baseDir);
  for (const db of databases) {
    const dbBase = perDatabaseBaseDir(baseDir, shellBuildId, db.name);
    if (await databaseRestorePending(dbBase, makePending(trialId, db.dbPath))) {
      return true;
    }
  }
  return false;
}

/**
 * Restores every snapshotted database (including WAL/SHM and symlink targets) with crash-safe
 * `.restore-pending` markers, and removes any trial database freshly created by the candidate.
 */
export async function restoreOverlayDatabases(
  baseDir: string,
  shellBuildId: string,
  trialId: string,
): Promise<void> {
  assertValidTrialId(trialId);
  const rawManifest = await readJsonFile<unknown>(
    backupManifestPath(baseDir, shellBuildId, trialId),
  );
  const existingSet = parseTrialBackupManifest(rawManifest, trialId);
  const databases = resolveTrialDatabasePaths(baseDir);
  for (const db of databases) {
    const dbBase = perDatabaseBaseDir(baseDir, shellBuildId, db.name);
    const hasBackupDir = NodeFS.existsSync(NodePath.join(dbBase, "runtime", "db-backup", trialId));
    // Only remove a live database when a strictly validated manifest confirms it did not exist
    // before the trial AND no backup directory exists for it.
    if (existingSet !== null && !existingSet.has(db.name) && !hasBackupDir) {
      await Promise.all([
        NodeFSP.rm(db.dbPath, { force: true }),
        NodeFSP.rm(`${db.dbPath}-wal`, { force: true }),
        NodeFSP.rm(`${db.dbPath}-shm`, { force: true }),
      ]);
      continue;
    }
    await restoreDatabaseBackup(dbBase, makePending(trialId, db.dbPath));
  }
}

async function removeEmptyBackupScaffolds(baseDir: string, shellBuildId: string): Promise<void> {
  const backupRoot = overlayDbBackupRoot(baseDir, shellBuildId);
  for (const db of resolveTrialDatabasePaths(baseDir)) {
    const dbBase = perDatabaseBaseDir(baseDir, shellBuildId, db.name);
    await NodeFSP.rmdir(NodePath.join(dbBase, "runtime", "db-backup")).catch(() => undefined);
    await NodeFSP.rmdir(NodePath.join(dbBase, "runtime")).catch(() => undefined);
    await NodeFSP.rmdir(dbBase).catch(() => undefined);
  }
  await NodeFSP.rmdir(backupRoot).catch(() => undefined);
}

/**
 * Discards snapshots for a completed or rolled-back trial and removes empty scaffold directories.
 */
export async function discardOverlayDatabases(
  baseDir: string,
  shellBuildId: string,
  trialId: string,
): Promise<void> {
  assertValidTrialId(trialId);
  const databases = resolveTrialDatabasePaths(baseDir);
  for (const db of databases) {
    const dbBase = perDatabaseBaseDir(baseDir, shellBuildId, db.name);
    await discardDatabaseBackup(dbBase, trialId);
  }
  await NodeFSP.rm(backupManifestPath(baseDir, shellBuildId, trialId), { force: true }).catch(
    () => undefined,
  );
  await removeEmptyBackupScaffolds(baseDir, shellBuildId);
}

/**
 * Cleans up orphaned trial backup directories left behind by a crashed backup step,
 * skipping any active trial or any backup with an unfinished restore marker.
 */
export async function pruneOrphanedOverlayBackups(
  baseDir: string,
  shellBuildId: string,
  keepTrialId?: string,
): Promise<void> {
  const backupRoot = overlayDbBackupRoot(baseDir, shellBuildId);
  if (!NodeFS.existsSync(backupRoot)) return;
  const rootEntries = await NodeFSP.readdir(backupRoot, { withFileTypes: true }).catch(() => []);
  const trialIds = new Set<string>();
  for (const entry of rootEntries) {
    if (entry.isFile() && entry.name.startsWith("manifest-") && entry.name.endsWith(".json")) {
      trialIds.add(entry.name.slice("manifest-".length, -".json".length));
    }
  }
  for (const db of resolveTrialDatabasePaths(baseDir)) {
    const backupsDir = NodePath.join(
      perDatabaseBaseDir(baseDir, shellBuildId, db.name),
      "runtime",
      "db-backup",
    );
    const entries = await NodeFSP.readdir(backupsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const id = entry.name.replace(/\.staging$/, "");
      if (id) trialIds.add(id);
    }
  }
  for (const id of trialIds) {
    if (keepTrialId && id === keepTrialId) continue;
    const pending = await overlayDatabaseRestorePending(baseDir, shellBuildId, id).catch(
      () => true,
    );
    if (pending) continue;
    await discardOverlayDatabases(baseDir, shellBuildId, id).catch(() => undefined);
  }
  await removeEmptyBackupScaffolds(baseDir, shellBuildId);
}
