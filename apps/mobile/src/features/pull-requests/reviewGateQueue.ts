import { normalizeReviewGateRepository, type PullRequestListEntry } from "@t3tools/contracts";
import { pullRequestListKey } from "@t3tools/client-runtime/pull-request-list";
import { comparePullRequestFreshness, gateTimestamp, withGateVeto } from "./pullRequestList";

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

export interface ReviewGateEnvironmentCandidate {
  readonly environmentId: string;
  readonly connected: boolean;
  readonly reviewGateRepository: string | null | undefined;
}

export function selectReviewGateRepository(
  candidates: readonly ReviewGateEnvironmentCandidate[],
): string | null {
  const ordered = [...candidates].sort(
    (left, right) =>
      Number(right.connected) - Number(left.connected) ||
      left.environmentId.localeCompare(right.environmentId),
  );
  for (const candidate of ordered) {
    const repo = normalizeReviewGateRepository(candidate.reviewGateRepository);
    if (repo) return repo;
  }
  return null;
}

export function pullRequestIsAuthoredByViewer(
  entry: Pick<ReviewGateQueueEntry, "author" | "host" | "environmentId">,
  viewers: Readonly<Record<string, string>>,
) {
  const viewer = viewers[entry.environmentId ? `${entry.environmentId} ${entry.host}` : entry.host];
  return Boolean(viewer && entry.author?.login.toLowerCase() === viewer.toLowerCase());
}

export function sameGitHubGateEvidence(a: ReviewGateQueueEntry, b: ReviewGateQueueEntry) {
  return (
    a.state === b.state &&
    a.headSha === b.headSha &&
    a.reviewDecision === b.reviewDecision &&
    a.gateOpinion === b.gateOpinion &&
    a.checksState === b.checksState &&
    a.isDraft === b.isDraft &&
    a.mergeability === b.mergeability &&
    a.rebaseRequired === b.rebaseRequired
  );
}

// Pick GitHub evidence across the entire group first. A pairwise choice can discard
// the latest observation in favor of an older row that happens to carry Fleet data.
export function selectGateEntry<Entry extends ReviewGateQueueEntry>(
  group: readonly [Entry, ...Entry[]],
  now: number,
): Entry {
  const latest = group.reduce((a, b) => {
    const order =
      comparePullRequestFreshness(b, a) ||
      Number(Boolean(b.headSha)) - Number(Boolean(a.headSha)) ||
      (b.environmentId ?? "").localeCompare(a.environmentId ?? "");
    return order > 0 ? b : a;
  });
  const selected = group.reduce((best, row) => {
    if (!sameGitHubGateEvidence(row, latest)) return best;
    const order =
      (gateTimestamp(row, now) ?? -1) - (gateTimestamp(best, now) ?? -1) ||
      (row.observedAt ?? 0) - (best.observedAt ?? 0) ||
      (row.environmentId ?? "").localeCompare(best.environmentId ?? "");
    return order > 0 ? row : best;
  }, latest);
  return group.reduce((row, other) => withGateVeto(row, other, now), selected);
}

export function reviewGateQueueRow<Entry extends ReviewGateQueueEntry>(
  entry: Entry,
  now = Date.now(),
): ReviewGateQueueRow<Entry> | null {
  if (entry.state !== "open") return null;
  if (entry.isDraft) return { entry, state: "blocked", reason: "draft" };
  if (entry.reviewDecision === "changes-requested" || entry.gateOpinion === "changes-requested")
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
  if (
    entry.gateOpinion === "approved" ||
    (entry.reviewDecision === "approved" && entry.gateOpinion !== "bot-only")
  )
    return { entry, state: "approved", reason: null };
  if (
    !entry.reviewGate ||
    gateTimestamp(entry, now) === null ||
    (entry.reviewGate.state === "ready" && !entry.gateOpinion)
  )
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
  repository: string,
  now = Date.now(),
  connected?: ReadonlySet<string>,
): readonly ReviewGateQueueRow<Entry>[] {
  const targetRepository = normalizeReviewGateRepository(repository);
  if (!targetRepository) return [];
  return entries
    .filter(
      (entry) =>
        entry.host.toLowerCase() === "github.com" &&
        entry.repository.toLowerCase() === targetRepository,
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
      return `<a href="https://github.com/${encodeURI(entry.repository.trim().toLowerCase())}/pull/${entry.number}">#${entry.number}</a> ${title}`;
    });
  return `<meta charset="utf-8">${lines.join("<br>")}`;
}
