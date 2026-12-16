// oxlint-disable-next-line effecttsgo/node-builtin-import -- Fork-only synchronous SQLite store follows FleetIndexDb.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Path of the separate organizer store.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as Schema from "effect/Schema";
import {
  ThreadId,
  WorkstreamSnapshot,
  WorkstreamBrief,
  WorkstreamPlacement,
  WorkstreamGoalLine,
  WorkstreamSuggestion,
  WorkstreamSendReceipt,
  type WorkstreamActivity,
} from "@t3tools/contracts";

const decodePlacement = Schema.decodeUnknownSync(Schema.fromJsonString(WorkstreamPlacement));
const decodeGoalLine = Schema.decodeUnknownSync(Schema.fromJsonString(WorkstreamGoalLine));
/** The current suggestions, what they were written from, and the groupings the owner has settled. */
const SuggestionState = Schema.Struct({
  covers: Schema.String,
  /** When the model last ran; null until it has. */
  ranAt: Schema.NullOr(Schema.Number),
  suggestions: Schema.Array(WorkstreamSuggestion),
  resolved: Schema.Array(Schema.Struct({ name: Schema.String, keys: Schema.Array(Schema.String) })),
});
type SuggestionState = typeof SuggestionState.Type;
const decodeSuggestionState = Schema.decodeUnknownSync(Schema.fromJsonString(SuggestionState));
const decodeBrief = Schema.decodeUnknownSync(Schema.fromJsonString(WorkstreamBrief));
const decodeSnapshot = Schema.decodeUnknownSync(Schema.fromJsonString(WorkstreamSnapshot));
const decodeSendDecision = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ target: Schema.String, why: Schema.String })),
);
const decodeReceipt = Schema.decodeUnknownSync(Schema.fromJsonString(WorkstreamSendReceipt));
export class WorkstreamDb {
  readonly #db: NodeSqlite.DatabaseSync;
  constructor(path: string) {
    if (path !== ":memory:") NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    this.#db = new NodeSqlite.DatabaseSync(path);
    this.#db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS chat_send_decisions (send_id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chat_sends (send_id TEXT PRIMARY KEY, name TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS chat_sends_name ON chat_sends(name);
      CREATE TABLE IF NOT EXISTS chat_leads (name TEXT PRIMARY KEY, thread_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chat_snapshots (name TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS placements (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS goals (name TEXT PRIMARY KEY, goal TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS goal_lines (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS suggestions (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS briefs (name TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS attempts (key TEXT PRIMARY KEY, attempted_at REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS placement_failures (id INTEGER PRIMARY KEY CHECK(id=1), failures INTEGER NOT NULL, retry_at REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS leases (key TEXT PRIMARY KEY, token TEXT NOT NULL, expires REAL NOT NULL);`);
    const columns = this.#db.prepare("PRAGMA table_info(chat_sends)").all();
    if (!columns.some((column) => column.name === "message_id"))
      this.#db.exec("ALTER TABLE chat_sends ADD COLUMN message_id TEXT");
    this.#db.exec(`
      INSERT OR IGNORE INTO goals SELECT name,json_extract(value,'$.goal') FROM briefs WHERE json_extract(value,'$.writtenAt')=0;
      DELETE FROM briefs WHERE json_extract(value,'$.writtenAt')=0;
    `);
  }
  lead(name: string): ThreadId | null {
    const row = this.#db.prepare("SELECT thread_id FROM chat_leads WHERE name=?").get(name);
    return row ? ThreadId.make(String(row.thread_id)) : null;
  }
  replaceLead(name: string, dead: ThreadId, requested: ThreadId) {
    this.#db
      .prepare("UPDATE chat_leads SET thread_id=? WHERE name=? AND thread_id=?")
      .run(requested, name, dead);
    const current = this.lead(name);
    if (!current) throw new Error("The Workstream claim changed while replacing its lead.");
    const snapshot = this.snapshot(name);
    if (snapshot) this.saveSnapshot({ ...snapshot, leadThreadId: current });
    return current;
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
    return row ? decodeSnapshot(row.value) : null;
  }
  saveSnapshot(value: WorkstreamSnapshot) {
    value = { ...value, members: value.members.slice(0, 300) };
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
  sendDecision(sendId: string): { target: string; why: string } | null {
    const row = this.#db
      .prepare("SELECT value FROM chat_send_decisions WHERE send_id=?")
      .get(sendId);
    return row ? decodeSendDecision(row.value) : null;
  }
  saveSendDecision(sendId: string, decision: { target: string; why: string }) {
    this.#db
      .prepare("INSERT OR IGNORE INTO chat_send_decisions VALUES (?,?)")
      .run(sendId, JSON.stringify(decision));
  }
  receipt(sendId: string): WorkstreamSendReceipt | null {
    const row = this.#db.prepare("SELECT value FROM chat_sends WHERE send_id=?").get(sendId);
    return row ? decodeReceipt(row.value) : null;
  }
  saveReceipt(receipt: WorkstreamSendReceipt) {
    this.#db
      .prepare("INSERT OR IGNORE INTO chat_sends (send_id,name,value,message_id) VALUES (?,?,?,?)")
      .run(
        receipt.sendId,
        receipt.name,
        JSON.stringify({ ...receipt, text: receipt.text.slice(0, 1000) }),
        receipt.messageId ?? null,
      );
    this.#db
      .prepare(
        "DELETE FROM chat_sends WHERE name=? AND send_id NOT IN (SELECT send_id FROM chat_sends WHERE name=? ORDER BY json_extract(value,'$.createdAt') DESC, rowid DESC LIMIT 50)",
      )
      .run(receipt.name, receipt.name);
  }
  sends(name: string, limit = 10): readonly WorkstreamSendReceipt[] {
    return this.#db
      .prepare(
        "SELECT value FROM chat_sends WHERE name=? ORDER BY json_extract(value,'$.createdAt') DESC, rowid DESC LIMIT ?",
      )
      .all(name, limit)
      .map((row) => decodeReceipt(row.value));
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
  goalLines(threads: readonly { environmentId: string; threadId: string }[]) {
    const read = this.#db.prepare("SELECT value FROM goal_lines WHERE key=?");
    return threads.flatMap((t) => {
      const row = read.get(JSON.stringify([t.environmentId, t.threadId]));
      return row ? [decodeGoalLine(row.value)] : [];
    });
  }
  saveGoalLine(value: WorkstreamGoalLine) {
    this.#db
      .prepare(
        "INSERT INTO goal_lines VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(JSON.stringify([value.environmentId, value.threadId]), JSON.stringify(value));
  }
  suggestionState(): SuggestionState {
    const row = this.#db.prepare("SELECT value FROM suggestions WHERE id=1").get();
    return row
      ? decodeSuggestionState(row.value)
      : { covers: "", ranAt: null, suggestions: [], resolved: [] };
  }
  /** Read and write in one synchronous step, so a concurrent caller never sees half an update. */
  updateSuggestionState(update: (state: SuggestionState) => SuggestionState) {
    const next = update(this.suggestionState());
    this.#db
      .prepare(
        "INSERT INTO suggestions VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
      )
      .run(JSON.stringify(next));
    return next;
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
      this.#db
        .prepare("UPDATE chat_sends SET name=?, value=json_set(value,'$.name',?) WHERE name=?")
        .run(to, to, from);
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
