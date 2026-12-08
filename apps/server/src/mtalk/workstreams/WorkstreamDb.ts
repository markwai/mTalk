// @effect-diagnostics-next-line nodeBuiltinImport:off -- Fork-only synchronous SQLite store follows FleetIndexDb.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Path of the separate organizer store.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as Schema from "effect/Schema";
import {
  ThreadId,
  WorkstreamSnapshot,
  WorkstreamForward,
  WorkstreamBrief,
  WorkstreamPlacement,
  type WorkstreamActivity,
} from "@t3tools/contracts";

const decodePlacement = Schema.decodeUnknownSync(Schema.fromJsonString(WorkstreamPlacement));
const decodeBrief = Schema.decodeUnknownSync(Schema.fromJsonString(WorkstreamBrief));
export class WorkstreamDb {
  readonly #db: NodeSqlite.DatabaseSync;
  constructor(path: string) {
    if (path !== ":memory:") NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    this.#db = new NodeSqlite.DatabaseSync(path);
    this.#db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS chat_leads (name TEXT PRIMARY KEY, thread_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chat_snapshots (name TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chat_forwards (id TEXT PRIMARY KEY, value TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS placements (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS goals (name TEXT PRIMARY KEY, goal TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS briefs (name TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS attempts (key TEXT PRIMARY KEY, attempted_at REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS placement_failures (id INTEGER PRIMARY KEY CHECK(id=1), failures INTEGER NOT NULL, retry_at REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS leases (key TEXT PRIMARY KEY, token TEXT NOT NULL, expires REAL NOT NULL);`);
    this.#db.exec(`
      INSERT OR IGNORE INTO goals SELECT name,json_extract(value,'$.goal') FROM briefs WHERE json_extract(value,'$.writtenAt')=0;
      DELETE FROM briefs WHERE json_extract(value,'$.writtenAt')=0;
    `);
  }
  claimLead(name: string, requested: ThreadId): ThreadId {
    this.#db.prepare("INSERT OR IGNORE INTO chat_leads VALUES (?,?)").run(name, requested);
    const row = this.#db.prepare("SELECT thread_id FROM chat_leads WHERE name=?").get(name)!;
    const threadId = ThreadId.make(String(row.thread_id));
    const snapshot = this.snapshot(name);
    if (snapshot && snapshot.leadThreadId !== threadId)
      this.saveSnapshot({ ...snapshot, leadThreadId: threadId });
    return threadId;
  }
  snapshot(name: string): WorkstreamSnapshot | null {
    const row = this.#db.prepare("SELECT value FROM chat_snapshots WHERE name=?").get(name);
    return row
      ? Schema.decodeUnknownSync(Schema.fromJsonString(WorkstreamSnapshot))(row.value)
      : null;
  }
  saveSnapshot(value: WorkstreamSnapshot) {
    const claimed = this.#db
      .prepare("SELECT thread_id FROM chat_leads WHERE name=?")
      .get(value.name);
    if (claimed) value = { ...value, leadThreadId: ThreadId.make(String(claimed.thread_id)) };
    this.#db
      .prepare(
        "INSERT INTO chat_snapshots VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
      )
      .run(value.name, JSON.stringify(value));
  }
  enqueue(value: WorkstreamForward) {
    this.#db
      .prepare("INSERT OR IGNORE INTO chat_forwards(id,value) VALUES (?,?)")
      .run(value.id, JSON.stringify(value));
  }
  forwards(id?: string, after = "") {
    const rows = id
      ? this.#db.prepare("SELECT value,delivered FROM chat_forwards WHERE id=?").all(id)
      : this.#db
          .prepare(
            "SELECT id,value,delivered FROM chat_forwards WHERE delivered=0 AND id>? ORDER BY id LIMIT 100",
          )
          .all(after);
    return rows.map((r) => ({
      ...Schema.decodeUnknownSync(Schema.fromJsonString(WorkstreamForward))(r.value),
      delivered: !!r.delivered,
    }));
  }
  acknowledge(id: string) {
    this.#db.prepare("UPDATE chat_forwards SET delivered=1 WHERE id=?").run(id);
  }
  close() {
    this.#db.close();
  }
  placements() {
    return this.#db
      .prepare("SELECT value FROM placements")
      .all()
      .map((r) => decodePlacement(r.value));
  }
  savePlacement(value: WorkstreamPlacement) {
    this.#db
      .prepare(
        "INSERT INTO placements VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(JSON.stringify([value.environmentId, value.threadId]), JSON.stringify(value));
  }
  forget(threads: readonly { environmentId: string; threadId: string }[]) {
    for (const t of threads)
      this.#db
        .prepare("DELETE FROM placements WHERE key=?")
        .run(JSON.stringify([t.environmentId, t.threadId]));
  }
  placementNextAt() {
    const attempt = this.#db
      .prepare("SELECT attempted_at FROM attempts WHERE key='placement-run'")
      .get();
    const lease = this.#db.prepare("SELECT expires FROM leases WHERE key='placement-run'").get();
    const failure = this.#db.prepare("SELECT retry_at FROM placement_failures WHERE id=1").get();
    return Math.max(
      Number(attempt?.attempted_at ?? 0) + (attempt ? 120_000 : 0),
      Number(lease?.expires ?? 0),
      Number(failure?.retry_at ?? 0),
    );
  }
  goal(name: string): string | null {
    const row = this.#db.prepare("SELECT goal FROM goals WHERE name=?").get(name);
    return row ? String(row.goal) : null;
  }
  saveGoal(name: string, goal: string) {
    this.#db
      .prepare("INSERT INTO goals VALUES (?,?) ON CONFLICT(name) DO UPDATE SET goal=excluded.goal")
      .run(name, goal);
  }
  rename(from: string, to: string, merge = false) {
    if (from === to) return;
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const lead = this.#db.prepare("SELECT thread_id FROM chat_leads WHERE name=?").get(from);
      if (lead) {
        if (!merge) {
          this.#db.prepare("DELETE FROM chat_leads WHERE name=?").run(to);
          this.#db
            .prepare("INSERT OR IGNORE INTO chat_leads VALUES (?,?)")
            .run(to, String(lead.thread_id));
        }
        this.#db.prepare("DELETE FROM chat_leads WHERE name=?").run(from);
      }
      const snapshot = this.snapshot(from);
      if (snapshot && !merge) this.saveSnapshot({ ...snapshot, name: to });
      this.#db.prepare("DELETE FROM chat_snapshots WHERE name=?").run(from);
      const brief = this.brief(from);
      const goal = this.goal(from);
      // A lost RPC response can replay a rename after its source records have moved.
      if (brief || goal !== null) {
        if (!merge) {
          this.#db.prepare("DELETE FROM briefs WHERE name=?").run(to);
          this.#db.prepare("DELETE FROM goals WHERE name=?").run(to);
        }
        if (brief && (!merge || !this.brief(to))) this.saveBrief({ ...brief, name: to });
        if (goal !== null && (!merge || this.goal(to) === null)) this.saveGoal(to, goal);
      }
      this.#db.prepare("DELETE FROM briefs WHERE name=?").run(from);
      this.#db.prepare("DELETE FROM goals WHERE name=?").run(from);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
  placementReady(now: number) {
    const row = this.#db.prepare("SELECT retry_at FROM placement_failures WHERE id=1").get();
    return !row || now >= Number(row.retry_at);
  }
  placementResult(now: number, success: boolean) {
    if (success) {
      this.#db.prepare("DELETE FROM placement_failures").run();
      return;
    }
    const row = this.#db.prepare("SELECT failures FROM placement_failures WHERE id=1").get();
    const failures = Number(row?.failures ?? 0) + 1;
    const delay = failures === 1 ? 120_000 : failures === 2 ? 600_000 : 3600_000;
    this.#db
      .prepare(
        "INSERT INTO placement_failures VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET failures=excluded.failures,retry_at=excluded.retry_at",
      )
      .run(failures, now + delay);
  }
  brief(name: string): WorkstreamBrief | null {
    const row = this.#db.prepare("SELECT value FROM briefs WHERE name=?").get(name);
    return row?.value ? decodeBrief(row.value) : null;
  }
  saveBrief(brief: WorkstreamBrief) {
    this.#db
      .prepare(
        "INSERT INTO briefs VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
      )
      .run(brief.name, JSON.stringify(brief));
  }
  claim(key: string, token: string, now: number, activity?: WorkstreamActivity, refresh = false) {
    const name = key;
    key = activity ? `brief:${name}` : "placement-run";
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const lease = this.#db.prepare("SELECT expires FROM leases WHERE key=?").get(key);
      const brief = activity ? this.brief(name) : null;
      const attempt = this.#db.prepare("SELECT attempted_at FROM attempts WHERE key=?").get(key);
      const floor =
        !refresh && attempt && now - Number(attempt.attempted_at) < (activity ? 600_000 : 120_000);
      const duplicate =
        brief &&
        !refresh &&
        (JSON.stringify(brief.activity) === JSON.stringify(activity) ||
          now - brief.writtenAt < 600_000);
      if ((lease && Number(lease.expires) > now) || duplicate || floor) {
        this.#db.exec("COMMIT");
        return false;
      }
      this.#db
        .prepare(
          "INSERT INTO leases VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET token=excluded.token, expires=excluded.expires",
        )
        .run(key, token, now + 300_000);
      this.#db
        .prepare(
          "INSERT INTO attempts VALUES (?,?) ON CONFLICT(key) DO UPDATE SET attempted_at=excluded.attempted_at",
        )
        .run(key, now);
      this.#db.exec("COMMIT");
      return true;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
  release(key: string, token: string, brief = false) {
    key = brief ? `brief:${key}` : "placement-run";
    this.#db.prepare("DELETE FROM leases WHERE key=? AND token=?").run(key, token);
  }
}
