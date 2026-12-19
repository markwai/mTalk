// oxlint-disable-next-line effecttsgo/node-builtin-import -- Fork-only synchronous SQLite store follows FleetIndexDb.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Path of the separate organizer store.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { PodArea } from "@t3tools/contracts";

export interface StoredPodPlacement {
  readonly key: string;
  readonly groupId: string;
  readonly source: "rule" | "model";
  readonly placedAt: number;
  readonly confirmed?: boolean;
}

export interface StoredPodNone {
  readonly key: string;
  readonly messageCount: number;
  readonly groupSignature: string;
  readonly recordedAt: number;
}

export class PodDb {
  readonly #db: NodeSqlite.DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    this.#db = new NodeSqlite.DatabaseSync(path);
    this.#db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS pod_placements (
        key TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        source TEXT NOT NULL,
        placed_at INTEGER NOT NULL,
        confirmed INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS pod_opt_outs (
        key TEXT PRIMARY KEY,
        recorded_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pod_none (
        key TEXT PRIMARY KEY,
        message_count INTEGER NOT NULL,
        group_signature TEXT NOT NULL,
        recorded_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pod_failures (
        id INTEGER PRIMARY KEY CHECK(id=1),
        failures INTEGER NOT NULL,
        retry_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pod_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pod_leases (
        key TEXT PRIMARY KEY,
        token TEXT NOT NULL,
        expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pod_areas (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        icon_json TEXT,
        group_ids_json TEXT NOT NULL,
        thread_keys_json TEXT NOT NULL,
        sort_order INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );`);
    const cols = this.#db.prepare("PRAGMA table_info(pod_placements)").all() as Array<{
      name: string;
    }>;
    if (!cols.some((c) => c.name === "confirmed")) {
      this.#db.exec("ALTER TABLE pod_placements ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 0");
    }
  }

  getPlacement(key: string): StoredPodPlacement | null {
    const row = this.#db
      .prepare("SELECT key, group_id, source, placed_at, confirmed FROM pod_placements WHERE key=?")
      .get(key) as
      | {
          key: string;
          group_id: string;
          source: "rule" | "model";
          placed_at: number;
          confirmed: number;
        }
      | undefined;
    return row
      ? {
          key: row.key,
          groupId: row.group_id,
          source: row.source,
          placedAt: row.placed_at,
          confirmed: row.confirmed === 1,
        }
      : null;
  }

  allPlacements(): Map<string, StoredPodPlacement> {
    const rows = this.#db
      .prepare("SELECT key, group_id, source, placed_at, confirmed FROM pod_placements")
      .all() as Array<{
      key: string;
      group_id: string;
      source: "rule" | "model";
      placed_at: number;
      confirmed: number;
    }>;
    return new Map(
      rows.map((row) => [
        row.key,
        {
          key: row.key,
          groupId: row.group_id,
          source: row.source,
          placedAt: row.placed_at,
          confirmed: row.confirmed === 1,
        },
      ]),
    );
  }

  savePlacement(placement: StoredPodPlacement): void {
    const confirmed = placement.confirmed ? 1 : 0;
    this.#db
      .prepare(
        `INSERT INTO pod_placements (key, group_id, source, placed_at, confirmed) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET group_id=excluded.group_id, source=excluded.source, placed_at=excluded.placed_at, confirmed=excluded.confirmed`,
      )
      .run(placement.key, placement.groupId, placement.source, placement.placedAt, confirmed);
    this.#db.prepare("DELETE FROM pod_none WHERE key=?").run(placement.key);
  }

  confirmPlacement(key: string): void {
    this.#db.prepare("UPDATE pod_placements SET confirmed=1 WHERE key=?").run(key);
  }

  deletePlacement(key: string): void {
    this.#db.prepare("DELETE FROM pod_placements WHERE key=?").run(key);
  }

  optedOutKeys(): Set<string> {
    const rows = this.#db.prepare("SELECT key FROM pod_opt_outs").all() as Array<{ key: string }>;
    return new Set(rows.map((r) => r.key));
  }

  setOptOut(keys: ReadonlyArray<string>, optedOut: boolean, now: number): void {
    const delPlacement = this.#db.prepare("DELETE FROM pod_placements WHERE key=?");
    const delNone = this.#db.prepare("DELETE FROM pod_none WHERE key=?");
    const insertOpt = this.#db.prepare(
      "INSERT INTO pod_opt_outs (key, recorded_at) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET recorded_at=excluded.recorded_at",
    );
    const delOpt = this.#db.prepare("DELETE FROM pod_opt_outs WHERE key=?");
    for (const key of keys) {
      delPlacement.run(key);
      delNone.run(key);
      if (optedOut) insertOpt.run(key, now);
      else delOpt.run(key);
    }
  }

  getNone(key: string): StoredPodNone | null {
    const row = this.#db
      .prepare("SELECT key, message_count, group_signature, recorded_at FROM pod_none WHERE key=?")
      .get(key) as
      | { key: string; message_count: number; group_signature: string; recorded_at: number }
      | undefined;
    return row
      ? {
          key: row.key,
          messageCount: row.message_count,
          groupSignature: row.group_signature,
          recordedAt: row.recorded_at,
        }
      : null;
  }

  allNone(): Map<string, StoredPodNone> {
    const rows = this.#db
      .prepare("SELECT key, message_count, group_signature, recorded_at FROM pod_none")
      .all() as Array<{
      key: string;
      message_count: number;
      group_signature: string;
      recorded_at: number;
    }>;
    return new Map(
      rows.map((row) => [
        row.key,
        {
          key: row.key,
          messageCount: row.message_count,
          groupSignature: row.group_signature,
          recordedAt: row.recorded_at,
        },
      ]),
    );
  }

  saveNone(entry: StoredPodNone): void {
    this.#db
      .prepare(
        `INSERT INTO pod_none (key, message_count, group_signature, recorded_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET message_count=excluded.message_count, group_signature=excluded.group_signature, recorded_at=excluded.recorded_at`,
      )
      .run(entry.key, entry.messageCount, entry.groupSignature, entry.recordedAt);
  }

  failureRetryAt(): number {
    const row = this.#db.prepare("SELECT retry_at FROM pod_failures WHERE id=1").get() as
      | { retry_at: number }
      | undefined;
    return row?.retry_at ?? 0;
  }

  recordFailure(now: number): number {
    const row = this.#db.prepare("SELECT failures FROM pod_failures WHERE id=1").get() as
      | { failures: number }
      | undefined;
    const failures = (row?.failures ?? 0) + 1;
    const delayMs = Math.min(60 * 60_000, 2 * 60_000 * 2 ** (failures - 1));
    const retryAt = now + delayMs;
    this.#db
      .prepare(
        "INSERT INTO pod_failures (id, failures, retry_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET failures=excluded.failures, retry_at=excluded.retry_at",
      )
      .run(failures, retryAt);
    return retryAt;
  }

  clearFailures(): void {
    this.#db.prepare("DELETE FROM pod_failures WHERE id=1").run();
  }

  lastRunAt(): number | null {
    const row = this.#db.prepare("SELECT value FROM pod_meta WHERE key='last_run_at'").get() as
      | { value: string }
      | undefined;
    if (!row) return null;
    const parsed = Number(row.value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  setLastRunAt(now: number): void {
    this.#db
      .prepare(
        "INSERT INTO pod_meta (key, value) VALUES ('last_run_at', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(String(now));
  }

  areasSignature(): string | null {
    const row = this.#db.prepare("SELECT value FROM pod_meta WHERE key='areas_signature'").get() as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  allAreas(): PodArea[] {
    const rows = this.#db
      .prepare(
        "SELECT id, name, icon_json, group_ids_json, thread_keys_json FROM pod_areas ORDER BY sort_order ASC",
      )
      .all() as Array<{
      id: string;
      name: string;
      icon_json: string | null;
      group_ids_json: string;
      thread_keys_json: string;
    }>;
    const areas: PodArea[] = [];
    for (const row of rows) {
      try {
        const groupIds = JSON.parse(row.group_ids_json) as unknown;
        const threadKeys = JSON.parse(row.thread_keys_json) as unknown;
        const icon = row.icon_json ? (JSON.parse(row.icon_json) as PodArea["icon"]) : undefined;
        if (!Array.isArray(groupIds) || !Array.isArray(threadKeys)) continue;
        areas.push({
          id: row.id,
          name: row.name,
          ...(icon ? { icon } : {}),
          groupIds: groupIds.filter((v): v is string => typeof v === "string"),
          threadKeys: threadKeys.filter((v): v is string => typeof v === "string"),
        });
      } catch {
        continue;
      }
    }
    return areas;
  }

  replaceAreas(areas: ReadonlyArray<PodArea>, signature: string, now: number): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.prepare("DELETE FROM pod_areas").run();
      const insert = this.#db.prepare(
        "INSERT INTO pod_areas (id, name, icon_json, group_ids_json, thread_keys_json, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      for (let i = 0; i < areas.length; i++) {
        const area = areas[i]!;
        insert.run(
          area.id,
          area.name,
          area.icon ? JSON.stringify(area.icon) : null,
          JSON.stringify(area.groupIds),
          JSON.stringify(area.threadKeys),
          i,
          now,
        );
      }
      this.#db
        .prepare(
          "INSERT INTO pod_meta (key, value) VALUES ('areas_signature', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .run(signature);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  acquireLease(key: string, token: string, now: number, ttlMs: number): boolean {
    const expires = now + ttlMs;
    this.#db.prepare("DELETE FROM pod_leases WHERE key=? AND expires<=?").run(key, now);
    const result = this.#db
      .prepare("INSERT OR IGNORE INTO pod_leases (key, token, expires) VALUES (?, ?, ?)")
      .run(key, token, expires);
    return Number(result.changes) > 0;
  }

  releaseLease(key: string, token: string): void {
    this.#db.prepare("DELETE FROM pod_leases WHERE key=? AND token=?").run(key, token);
  }

  close(): void {
    this.#db.close();
  }
}
