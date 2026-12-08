// @effect-diagnostics nodeBuiltinImport:off -- Fork-only synchronous SQLite journal, separate from statev2.
import * as NodeSqlite from "node:sqlite";
import { MtalkConfigChange, MtalkPendingChange } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

const decodeChange = Schema.decodeUnknownSync(MtalkConfigChange);
const decodePending = Schema.decodeUnknownSync(MtalkPendingChange);

export class AppJournal {
  readonly db: NodeSqlite.DatabaseSync;
  constructor(path: string) {
    this.db = new NodeSqlite.DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS intents (id TEXT PRIMARY KEY, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS changes (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pending (id TEXT PRIMARY KEY, expires_at TEXT NOT NULL, record TEXT NOT NULL);`);
  }
  prune(now: number) {
    this.db
      .prepare("DELETE FROM changes WHERE applied_at < ?")
      .run(DateTime.formatIso(DateTime.makeUnsafe(now - 30 * 86400000)));
    this.db
      .prepare("DELETE FROM pending WHERE expires_at <= ?")
      .run(DateTime.formatIso(DateTime.makeUnsafe(now)));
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
  intent(change: MtalkConfigChange) {
    this.db
      .prepare("INSERT INTO intents VALUES (?, ?)")
      .run(change.changeId, JSON.stringify(change));
  }
  intents() {
    return this.db
      .prepare("SELECT record FROM intents")
      .all()
      .map((row) => decodeChange(JSON.parse(String(row.record))));
  }
  discardIntent(id: string) {
    this.db.prepare("DELETE FROM intents WHERE id = ?").run(id);
  }
  finish(change: MtalkConfigChange) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.save(change);
      if (change.revertsChangeId) {
        const original = this.changes().find((entry) => entry.changeId === change.revertsChangeId);
        if (original) this.save({ ...original, revertedAt: change.appliedAt });
      }
      this.discardIntent(change.changeId);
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
