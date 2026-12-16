// oxlint-disable effecttsgo/node-builtin-import -- Thin Node wrapper delegating to serviceLauncher's sync/async filesystem backup primitives.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { overlayDbBackupRoot, resolveTrialDatabasePaths } from "@t3tools/shared/mtalk/overlay";

import {
  backupDatabaseOnce,
  databaseBackupBlocker,
  databaseRestorePending,
  discardDatabaseBackup,
  restoreDatabaseBackup,
} from "../../serviceLauncher.ts";

function perDatabaseBaseDir(baseDir: string, shellBuildId: string, dbName: string): string {
  return NodePath.join(overlayDbBackupRoot(baseDir, shellBuildId), dbName);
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
 * Preserves completed snapshots across retries.
 */
export async function backupOverlayDatabasesOnce(
  baseDir: string,
  shellBuildId: string,
  trialId: string,
  signal: AbortSignal = new AbortController().signal,
): Promise<void> {
  const databases = resolveTrialDatabasePaths(baseDir);
  for (const db of databases) {
    if (!NodeFS.existsSync(db.dbPath)) continue;
    const dbBase = perDatabaseBaseDir(baseDir, shellBuildId, db.name);
    await NodeFSP.mkdir(dbBase, { recursive: true, mode: 0o700 });
    await backupDatabaseOnce(dbBase, makePending(trialId, db.dbPath), signal);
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
 * `.restore-pending` markers.
 */
export async function restoreOverlayDatabases(
  baseDir: string,
  shellBuildId: string,
  trialId: string,
): Promise<void> {
  const databases = resolveTrialDatabasePaths(baseDir);
  for (const db of databases) {
    const dbBase = perDatabaseBaseDir(baseDir, shellBuildId, db.name);
    await restoreDatabaseBackup(dbBase, makePending(trialId, db.dbPath));
  }
}

/**
 * Discards snapshots for a completed or rolled-back trial.
 */
export async function discardOverlayDatabases(
  baseDir: string,
  shellBuildId: string,
  trialId: string,
): Promise<void> {
  const databases = resolveTrialDatabasePaths(baseDir);
  for (const db of databases) {
    const dbBase = perDatabaseBaseDir(baseDir, shellBuildId, db.name);
    await discardDatabaseBackup(dbBase, trialId);
  }
}
