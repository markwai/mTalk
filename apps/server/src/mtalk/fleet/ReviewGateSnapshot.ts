// oxlint-disable effecttsgo/node-builtin-import -- The read-only Fleet snapshot adapter uses native synchronous SQLite and path APIs.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  normalizeReviewGateRepository,
  PositiveInt,
  REVIEW_GATE_SNAPSHOT_MAX_AGE_MS,
  type PullRequestListEntry,
  type PullRequestReviewGate,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

const isDigest = Schema.is(
  Schema.Struct({
    source: Schema.Literal("digest"),
    v: Schema.Literal(2),
    at: Schema.String,
    entries: Schema.Array(Schema.Unknown),
  }),
);

const DigestEntry = Schema.Struct({
  repo: Schema.String,
  number: PositiveInt,
  head: Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i)),
  stage: Schema.String,
  notes: Schema.Array(Schema.String),
});
const isDigestEntry = Schema.is(DigestEntry);

interface ReviewGateSnapshotRow extends PullRequestReviewGate {
  readonly headSha: string;
}
export type ReviewGateSnapshot = ReadonlyMap<string, ReviewGateSnapshotRow>;

function stateFor({ stage, notes }: typeof DigestEntry.Type): PullRequestReviewGate["state"] {
  if (stage === "review" && notes.includes("needs a gate run")) return "ready";
  if (stage === "ready" || stage === "approved_blocked") return "approved";
  if (["posted", "gate_reviewing", "bots", "approved_busy", "unknown"].includes(stage))
    return "waiting";
  return "blocked";
}

export function readReviewGateSnapshot(input: {
  readonly homeDirectory: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly now: number;
  readonly repository: string;
}): ReviewGateSnapshot {
  const repository = normalizeReviewGateRepository(input.repository);
  if (!repository) return new Map();
  const stateDirectory =
    input.environment?.XDG_STATE_HOME?.trim() ||
    NodePath.join(input.homeDirectory, ".local", "state");
  const path = NodePath.join(stateDirectory, "fleet", "fleet.db");
  try {
    using database = new NodeSqlite.DatabaseSync(path, { readOnly: true, timeout: 50 });
    const row = database.prepare("SELECT value FROM meta WHERE key = 'digest:snapshot'").get();
    if (typeof row?.value !== "string") return new Map();
    const snapshot: unknown = JSON.parse(row.value);
    if (!isDigest(snapshot)) return new Map();

    const snapshotAt = Date.parse(snapshot.at);
    const age = input.now - snapshotAt;
    // Fleet writes toISOString(). Date.parse alone also accepts invalid dates like February 29, 2026.
    if (
      !Number.isFinite(age) ||
      age < 0 ||
      age > REVIEW_GATE_SNAPSHOT_MAX_AGE_MS ||
      DateTime.formatIso(DateTime.makeUnsafe(snapshotAt)) !== snapshot.at
    )
      return new Map();

    const result = new Map<string, ReviewGateSnapshotRow>();
    for (const entry of snapshot.entries) {
      if (!isDigestEntry(entry) || entry.repo.toLowerCase() !== repository) continue;
      const key = `${repository}#${entry.number}`;
      result.set(key, {
        headSha: entry.head.toLowerCase(),
        state: stateFor(entry),
        snapshotAt: snapshot.at,
      });
    }
    return result;
  } catch {
    return new Map();
  }
}

export function reviewGateForPullRequest(
  snapshot: ReviewGateSnapshot,
  input: Pick<PullRequestListEntry, "repository" | "number" | "headSha">,
): PullRequestReviewGate | undefined {
  const row = snapshot.get(`${input.repository.toLowerCase()}#${input.number}`);
  return row && row.headSha === input.headSha?.toLowerCase()
    ? { state: row.state, snapshotAt: row.snapshotAt }
    : undefined;
}
