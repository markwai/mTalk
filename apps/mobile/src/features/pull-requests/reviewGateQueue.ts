import {
  REVIEW_GATE_REPOSITORY,
  REVIEW_GATE_SNAPSHOT_MAX_AGE_MS,
  type PullRequestListEntry,
} from "@t3tools/contracts";
import { pullRequestListKey } from "@t3tools/client-runtime/pull-request-list";

export type ReviewGateQueueState = "ready" | "blocked" | "approved" | "waiting";

export type ReviewGateQueueBlockReason =
  | "draft"
  | "changes-requested"
  | "merge-conflicts"
  | "needs-rebase"
  | "checks-failing"
  | "checks-running"
  | "checks-unavailable"
  | "merge-state-unavailable"
  | "review-gate-unavailable"
  | "review-gate-blocked";

export type ReviewGateQueueEntry = PullRequestListEntry & { readonly environmentId?: string };

export interface ReviewGateQueueRow<Entry extends ReviewGateQueueEntry = ReviewGateQueueEntry> {
  readonly entry: Entry;
  readonly state: ReviewGateQueueState;
  readonly reason: ReviewGateQueueBlockReason | null;
}

export interface ReviewGateQueueRevalidation {
  readonly ready: readonly ReviewGateQueueRow[];
  readonly changed: number;
  readonly failed: number;
}

export function pullRequestIsAuthoredByViewer(
  entry: Pick<ReviewGateQueueEntry, "author" | "host" | "environmentId">,
  viewers: Readonly<Record<string, string>>,
) {
  const viewer = viewers[entry.environmentId ? `${entry.environmentId} ${entry.host}` : entry.host];
  return Boolean(viewer && entry.author?.login.toLowerCase() === viewer.toLowerCase());
}

function gateTimestamp(entry: ReviewGateQueueEntry, now: number) {
  if (!entry.headSha || !entry.reviewGate) return null;
  const at = Date.parse(entry.reviewGate.snapshotAt);
  return Number.isFinite(at) && at <= now && now - at <= REVIEW_GATE_SNAPSHOT_MAX_AGE_MS
    ? at
    : null;
}

// A newer GitHub revision takes precedence over an older machine's Fleet decision.
export function preferGateEntry(
  held: ReviewGateQueueEntry,
  candidate: ReviewGateQueueEntry,
  now: number,
) {
  const updated = Date.parse(candidate.updatedAt) - Date.parse(held.updatedAt);
  if (updated) return updated > 0;
  // CI and reviews may change without a push. A more recent read wins on conflicting
  // GitHub evidence, but a second machine with the same evidence need not run Fleet.
  const observed = (candidate.observedAt ?? 0) - (held.observedAt ?? 0);
  if (
    observed &&
    ((held.headSha && candidate.headSha && held.headSha !== candidate.headSha) ||
      candidate.reviewDecision !== held.reviewDecision ||
      candidate.botApprovalOnly !== held.botApprovalOnly ||
      candidate.checksState !== held.checksState ||
      candidate.isDraft !== held.isDraft ||
      candidate.mergeability !== held.mergeability ||
      candidate.rebaseRequired !== held.rebaseRequired)
  )
    return observed > 0;
  return (gateTimestamp(candidate, now) ?? -1) > (gateTimestamp(held, now) ?? -1);
}

export function reviewGateQueueRow<Entry extends ReviewGateQueueEntry>(
  entry: Entry,
  now = Date.now(),
): ReviewGateQueueRow<Entry> | null {
  if (entry.state !== "open") return null;
  if (entry.isDraft) return { entry, state: "blocked", reason: "draft" };
  if (entry.reviewDecision === "changes-requested")
    return { entry, state: "blocked", reason: "changes-requested" };
  if (entry.mergeability === "conflicting")
    return { entry, state: "blocked", reason: "merge-conflicts" };
  if (entry.rebaseRequired === true) return { entry, state: "blocked", reason: "needs-rebase" };
  if (entry.checksState === "failing") return { entry, state: "blocked", reason: "checks-failing" };
  if (entry.checksState === "pending") return { entry, state: "blocked", reason: "checks-running" };
  if (entry.checksState !== "passing")
    return { entry, state: "blocked", reason: "checks-unavailable" };
  if (entry.mergeability !== "mergeable")
    return { entry, state: "blocked", reason: "merge-state-unavailable" };
  if (entry.reviewDecision === "approved" && !entry.botApprovalOnly)
    return { entry, state: "approved", reason: null };
  if (!entry.reviewGate || gateTimestamp(entry, now) === null)
    return { entry, state: "blocked", reason: "review-gate-unavailable" };
  switch (entry.reviewGate.state) {
    case "approved":
    case "waiting":
    case "ready":
      return { entry, state: entry.reviewGate.state, reason: null };
    default:
      return { entry, state: "blocked", reason: "review-gate-blocked" };
  }
}

export function reviewGateQueueRows<Entry extends ReviewGateQueueEntry>(
  entries: readonly Entry[],
  viewers: Readonly<Record<string, string>>,
  now = Date.now(),
  connected?: ReadonlySet<string>,
): readonly ReviewGateQueueRow<Entry>[] {
  return entries
    .filter(
      (entry) =>
        entry.host.toLowerCase() === "github.com" &&
        entry.repository.toLowerCase() === REVIEW_GATE_REPOSITORY,
    )
    .filter((entry) => pullRequestIsAuthoredByViewer(entry, viewers))
    .flatMap((entry) => {
      const row = reviewGateQueueRow(entry, now);
      if (!row) return [];
      if (row.state === "ready" && connected && !connected.has(entry.environmentId ?? ""))
        return [{ entry, state: "blocked" as const, reason: "review-gate-unavailable" as const }];
      return [row];
    });
}

export function reviewGateQueueRevalidation(
  requested: readonly ReviewGateQueueRow[],
  fresh: ReadonlyMap<string, ReviewGateQueueRow>,
  failedEnvironmentIds: ReadonlySet<string> = new Set(),
): ReviewGateQueueRevalidation {
  const ready: ReviewGateQueueRow[] = [];
  let changed = 0;
  let failed = 0;
  for (const row of requested) {
    const environmentId = row.entry.environmentId;
    if (environmentId !== undefined && failedEnvironmentIds.has(String(environmentId))) {
      failed += 1;
      continue;
    }
    const next = fresh.get(reviewGateQueueKey(row.entry));
    if (
      row.state === "ready" &&
      next?.state === "ready" &&
      row.entry.headSha &&
      row.entry.headSha === next.entry.headSha &&
      row.entry.author?.login.toLowerCase() === next.entry.author?.login.toLowerCase()
    )
      ready.push(next);
    else changed += 1;
  }
  return { ready, changed, failed };
}

export function reviewGateQueueKey(
  entry: Pick<ReviewGateQueueEntry, "environmentId" | "host" | "repository" | "number">,
) {
  return `${entry.environmentId ?? ""}:${pullRequestListKey(entry)}`;
}

// Expo derives rich and plain text from this HTML. Keep PR titles out of link attributes.
export function reviewGateRequestHtml(rows: readonly ReviewGateQueueRow[]) {
  const lines = rows
    .filter((row) => row.state === "ready")
    .map(({ entry }) => {
      const title = entry.title
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replace(/[\r\n]+/g, " ");
      return `<a href="https://github.com/${REVIEW_GATE_REPOSITORY}/pull/${entry.number}">#${entry.number}</a> ${title}`;
    });
  return `<meta charset="utf-8">${lines.join("<br>")}`;
}
