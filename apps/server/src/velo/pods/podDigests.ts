import {
  type EnvironmentId,
  PodError,
  type PodThreadDigest,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const readPodDigests = Effect.fn("PodDigests.read")(function* (
  environmentId: EnvironmentId,
  threadIds: readonly ThreadId[],
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* Effect.forEach(threadIds.slice(0, 300), (threadId) =>
    Effect.gen(function* () {
      const threads = yield* sql<{ title: string }>`
        SELECT title
        FROM orchestration_v2_projection_threads
        WHERE thread_id=${threadId} AND deleted_at IS NULL`;
      if (!threads[0]) return [];

      const counts = yield* sql<{ owners: number; assistants: number }>`
        SELECT
          COALESCE(SUM(role='user' AND json_extract(payload_json,'$.createdBy')='user'), 0) AS owners,
          COUNT(DISTINCT CASE
            WHEN role='assistant' AND streaming=0
              AND (run_id IS NULL OR EXISTS(SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.run_id=m.run_id AND r.status='completed'))
            THEN COALESCE(run_id, message_id)
          END) AS assistants
        FROM orchestration_v2_projection_messages m
        WHERE thread_id=${threadId}`;

      const first = yield* sql<{ text: string | null; scheduled: string | null }>`
        SELECT
          substr(json_extract(payload_json,'$.text'), 1, 240) AS text,
          json_extract(payload_json,'$.scheduledTaskId') AS scheduled
        FROM orchestration_v2_projection_messages
        WHERE thread_id=${threadId} AND role='user'
        ORDER BY created_at, message_id
        LIMIT 1`;

      const lastOwner = yield* sql<{ text: string | null }>`
        SELECT substr(json_extract(payload_json,'$.text'), 1, 240) AS text
        FROM orchestration_v2_projection_messages
        WHERE thread_id=${threadId}
          AND role='user'
          AND json_extract(payload_json,'$.createdBy')='user'
          AND json_extract(payload_json,'$.scheduledTaskId') IS NULL
        ORDER BY created_at DESC, message_id DESC
        LIMIT 1`;

      const lastAssistant = yield* sql<{ text: string | null; created_at: string | null }>`
        SELECT
          substr(json_extract(payload_json,'$.text'), 1, 280) AS text,
          created_at
        FROM orchestration_v2_projection_messages m
        WHERE thread_id=${threadId}
          AND role='assistant'
          AND length(trim(COALESCE(json_extract(payload_json,'$.text'), ''))) > 0
          AND (
            streaming=0
            OR run_id IS NULL
            OR EXISTS(SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.run_id=m.run_id AND r.status='completed')
          )
        ORDER BY created_at DESC, message_id DESC
        LIMIT 1`;

      const latest = yield* sql<{ message_id: string }>`
        SELECT message_id
        FROM orchestration_v2_projection_messages m
        WHERE thread_id=${threadId}
          AND (
            (role='user' AND json_extract(payload_json,'$.createdBy')='user')
            OR (role='assistant' AND streaming=0 AND (run_id IS NULL OR EXISTS(SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.run_id=m.run_id AND r.status='completed')))
          )
        ORDER BY created_at DESC, message_id DESC
        LIMIT 1`;

      const digest: PodThreadDigest = {
        environmentId,
        threadId,
        title: threads[0].title,
        messageCount: (counts[0]?.owners ?? 0) + (counts[0]?.assistants ?? 0),
        latestMessageId: latest[0]?.message_id ?? "",
        firstUser: first[0]?.text ?? "",
        lastUser: lastOwner[0]?.text ?? "",
        lastAssistant: lastAssistant[0]?.text ?? "",
        lastAssistantAt: lastAssistant[0]?.created_at ?? null,
        finished: (counts[0]?.assistants ?? 0) > 0,
        scheduled: Boolean(first[0]?.scheduled),
      };
      return [digest];
    }).pipe(Effect.mapError((cause) => new PodError({ stage: "digest", cause }))),
  ).pipe(Effect.map((rows) => rows.flat()));
});
