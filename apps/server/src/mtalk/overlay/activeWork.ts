// oxlint-disable-next-line effecttsgo/node-builtin-import -- Read-only SQLite file probe for standalone CLI invocations.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

// SQLite requires the partial index's own WHERE predicate (`queued..waiting`) alongside the narrower
// executing filter (`queued..running`) to use `orchestration_v2_projection_runs_recovery_idx`.
const ACTIVE_RUNS_SQL = `
  SELECT COUNT(*) AS count
  FROM orchestration_v2_projection_runs
  WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
    AND status IN ('queued', 'preparing', 'starting', 'running')
`;

// Running background commands & subagents held by provider threads (matches KeepAwake.ts).
const PENDING_BACKGROUND_WORK_SQL = `
  SELECT COUNT(*) AS count
  FROM orchestration_v2_projection_provider_threads AS provider_thread
  WHERE (CASE WHEN json_valid(provider_thread.payload_json)
         THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
         ELSE 0 END)
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_threads AS owner
      WHERE owner.thread_id = provider_thread.thread_id AND owner.deleted_at IS NOT NULL
    )
    AND EXISTS (
      SELECT 1 FROM json_each(
        CASE WHEN json_valid(provider_thread.payload_json)
        THEN provider_thread.payload_json ELSE '{}' END,
        '$.pendingBackgroundTasks'
      ) AS task
      WHERE json_extract(task.value, '$.awaited') = 1
        OR json_extract(task.value, '$.kind') IN ('subagent', 'background_task')
    )
`;

/**
 * Counts actively executing agent runs (`queued`, `preparing`, `starting`, `running`) plus active
 * background commands/subagents held by provider threads. Deliberately excludes `waiting` runs
 * (parked on human approval/question) and PR watches. Fails closed (propagates SQL errors) so
 * callers never misclassify an unreadable database as idle.
 */
export const countActiveAgentTurns = Effect.fn("mtalk.overlay.countActiveAgentTurns")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const runRows = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count
    FROM orchestration_v2_projection_runs
    WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
      AND status IN ('queued', 'preparing', 'starting', 'running')
  `.pipe(NodeSqliteClient.readOnly);
  const bgRows = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count
    FROM orchestration_v2_projection_provider_threads AS provider_thread
    WHERE (CASE WHEN json_valid(provider_thread.payload_json)
           THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
           ELSE 0 END)
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads AS owner
        WHERE owner.thread_id = provider_thread.thread_id AND owner.deleted_at IS NOT NULL
      )
      AND EXISTS (
        SELECT 1 FROM json_each(
          CASE WHEN json_valid(provider_thread.payload_json)
          THEN provider_thread.payload_json ELSE '{}' END,
          '$.pendingBackgroundTasks'
        ) AS task
        WHERE json_extract(task.value, '$.awaited') = 1
          OR json_extract(task.value, '$.kind') IN ('subagent', 'background_task')
      )
  `.pipe(NodeSqliteClient.readOnly);
  return (runRows[0]?.count ?? 0) + (bgRows[0]?.count ?? 0);
});

export type ActiveWorkProbeResult =
  | { readonly ok: true; readonly count: number }
  | { readonly ok: false; readonly reason: string };

/**
 * Read-only probe used by standalone CLI commands (`mtalk update`) that do not hold a live
 * `SqlClient` layer. Returns `{ ok: true, count: 0 }` when the database does not exist yet, and
 * fails closed (`{ ok: false, reason }`) when an existing database cannot be inspected.
 */
export function probeActiveAgentTurnsFromFile(dbPath: string): ActiveWorkProbeResult {
  if (!NodeFS.existsSync(dbPath)) return { ok: true, count: 0 };
  let db: NodeSqlite.DatabaseSync | null = null;
  try {
    db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    const runRow = db.prepare(ACTIVE_RUNS_SQL).get() as { readonly count?: number } | undefined;
    let bgCount = 0;
    try {
      const bgRow = db.prepare(PENDING_BACKGROUND_WORK_SQL).get() as
        | { readonly count?: number }
        | undefined;
      bgCount = typeof bgRow?.count === "number" ? bgRow.count : 0;
    } catch (bgErr) {
      // Older test DBs may lack the provider_threads table; only tolerate missing table, fail closed otherwise.
      const msg = bgErr instanceof Error ? bgErr.message : String(bgErr);
      if (!msg.includes("no such table")) {
        throw bgErr;
      }
    }
    const runCount = typeof runRow?.count === "number" ? runRow.count : 0;
    return { ok: true, count: runCount + bgCount };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error on read-only probe.
    }
  }
}

export function countActiveAgentTurnsFromFile(dbPath: string): number {
  const probe = probeActiveAgentTurnsFromFile(dbPath);
  if (!probe.ok) {
    throw new Error(`Could not inspect active agent work in ${dbPath}: ${probe.reason}`);
  }
  return probe.count;
}
