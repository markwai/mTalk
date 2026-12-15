// @effect-diagnostics nodeBuiltinImport:off -- Fork-only synchronous SQLite journal, separate from statev2.
import * as NodeSqlite from "node:sqlite";
import { MtalkConfigChange, MtalkPendingChange } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

const decodeChange = Schema.decodeUnknownSync(MtalkConfigChange);
const decodePending = Schema.decodeUnknownSync(MtalkPendingChange);

export interface JournalSecretMeta {
  readonly beforeHash: string;
  readonly afterHash: string;
  readonly hadSecretBefore: boolean;
  readonly secretChanged: boolean;
}

export class AppJournal {
  readonly db: NodeSqlite.DatabaseSync;
  constructor(path: string) {
    this.db = new NodeSqlite.DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS intents (id TEXT PRIMARY KEY, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS changes (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pending (id TEXT PRIMARY KEY, expires_at TEXT NOT NULL, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS secret_meta (
        id TEXT PRIMARY KEY,
        before_hash TEXT NOT NULL,
        after_hash TEXT NOT NULL,
        had_secret_before INTEGER NOT NULL,
        secret_changed INTEGER NOT NULL
      );`);
  }
  prune(now: number) {
    this.db
      .prepare("DELETE FROM changes WHERE applied_at < ?")
      .run(DateTime.formatIso(DateTime.makeUnsafe(now - 30 * 86400000)));
    this.db
      .prepare("DELETE FROM pending WHERE expires_at <= ?")
      .run(DateTime.formatIso(DateTime.makeUnsafe(now)));
    this.db.exec(
      "DELETE FROM secret_meta WHERE id NOT IN (SELECT id FROM changes UNION SELECT id FROM intents)",
    );
  }
  changes() {
    return this.db
      .prepare("SELECT record FROM changes ORDER BY applied_at DESC")
      .all()
      .map((row) => decodeChange(JSON.parse(String(row.record))));
  }
  pending() {
    return this.db
      .prepare("SELECT record FROM pending ORDER BY expires_at DESC")
      .all()
      .map((row) => decodePending(JSON.parse(String(row.record))));
  }
  meta(id: string): JournalSecretMeta | undefined {
    const row = this.db
      .prepare(
        "SELECT before_hash, after_hash, had_secret_before, secret_changed FROM secret_meta WHERE id = ?",
      )
      .get(id) as
      | {
          before_hash: string;
          after_hash: string;
          had_secret_before: number;
          secret_changed: number;
        }
      | undefined;
    if (!row) return undefined;
    return {
      beforeHash: row.before_hash,
      afterHash: row.after_hash,
      hadSecretBefore: row.had_secret_before === 1,
      secretChanged: row.secret_changed === 1,
    };
  }
  saveMeta(id: string, meta: JournalSecretMeta) {
    this.db
      .prepare("INSERT OR REPLACE INTO secret_meta VALUES (?, ?, ?, ?, ?)")
      .run(
        id,
        meta.beforeHash,
        meta.afterHash,
        meta.hadSecretBefore ? 1 : 0,
        meta.secretChanged ? 1 : 0,
      );
  }
  save(change: MtalkConfigChange) {
    this.db
      .prepare("INSERT OR REPLACE INTO changes VALUES (?, ?, ?)")
      .run(change.changeId, change.appliedAt, JSON.stringify(change));
  }
  stage(pending: MtalkPendingChange) {
    this.db
      .prepare("INSERT INTO pending VALUES (?, ?, ?)")
      .run(pending.pendingId, pending.expiresAt, JSON.stringify(pending));
  }
  consume(id: string) {
    this.db.prepare("DELETE FROM pending WHERE id = ?").run(id);
  }
  intent(change: MtalkConfigChange, meta?: JournalSecretMeta) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare("INSERT INTO intents VALUES (?, ?)")
        .run(change.changeId, JSON.stringify(change));
      if (meta) this.saveMeta(change.changeId, meta);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  intents() {
    return this.db
      .prepare("SELECT record FROM intents")
      .all()
      .map((row) => decodeChange(JSON.parse(String(row.record))));
  }
  discardIntent(id: string) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM intents WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM secret_meta WHERE id = ?").run(id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  finish(change: MtalkConfigChange, meta?: JournalSecretMeta) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.save(change);
      if (meta) this.saveMeta(change.changeId, meta);
      if (change.revertsChangeId) {
        const original = this.changes().find((entry) => entry.changeId === change.revertsChangeId);
        if (original) this.save({ ...original, revertedAt: change.appliedAt });
      }
      this.db.prepare("DELETE FROM intents WHERE id = ?").run(change.changeId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  close() {
    this.db.close();
  }
}
