// oxlint-disable-next-line effecttsgo/node-builtin-import -- Read-only SQLite file probe for standalone CLI invocations.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

/**
 * Counts actively executing agent runs (`queued`, `preparing`, `starting`, `running`).
 * Deliberately excludes `waiting` (parked on human approval/question) and PR watches.
 */
export const countActiveAgentTurns = Effect.fn("mtalk.overlay.countActiveAgentTurns")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count
      FROM orchestration_v2_projection_runs
      WHERE status IN ('queued', 'preparing', 'starting', 'running')
    `.pipe(NodeSqliteClient.readOnly);
  return rows[0]?.count ?? 0;
});

/**
 * Read-only fallback used by standalone CLI commands (`mtalk update`) that do not hold a live
 * `SqlClient` layer. Returns `0` when the database does not exist or cannot be inspected.
 */
export function countActiveAgentTurnsFromFile(dbPath: string): number {
  if (!NodeFS.existsSync(dbPath)) return 0;
  let db: NodeSqlite.DatabaseSync | null = null;
  try {
    db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    const row = db
      .prepare(
        "SELECT COUNT(*) AS count FROM orchestration_v2_projection_runs WHERE status IN ('queued', 'preparing', 'starting', 'running')",
      )
      .get() as { readonly count?: number } | undefined;
    return typeof row?.count === "number" ? row.count : 0;
  } catch {
    return 0;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error on read-only fallback.
    }
  }
}
