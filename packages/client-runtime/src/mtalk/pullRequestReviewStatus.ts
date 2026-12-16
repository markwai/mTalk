import type { ThreadPullRequestLink } from "@t3tools/contracts";
import { podPrKey } from "@t3tools/shared/mtalk/pods";

export { podPrKey as prKey };

export type ReviewStatusPart =
  | {
      readonly kind: "changes";
      readonly who: string;
      readonly more: number;
      readonly at: string | null;
    }
  | {
      readonly kind: "approved";
      readonly who: string;
      readonly more: number;
      readonly at: string | null;
    }
  | { readonly kind: "rereview"; readonly who: readonly string[] }
  | { readonly kind: "commented"; readonly who: readonly string[] }
  | { readonly kind: "threads"; readonly count: number; readonly lastReplyAt: string | null }
  | { readonly kind: "waiting-on"; readonly count: number }
  | { readonly kind: "not-started" }
  | { readonly kind: "no-reviewers" }
  | { readonly kind: "checks-running" }
  | { readonly kind: "requested"; readonly at: string }
  | { readonly kind: "checks-passed"; readonly at: string };

function prBlocker(p: ThreadPullRequestLink) {
  const s = p.snapshot;
  if (!s || s.state !== "open") return null;
  const r = s.review;
  if (s.mergeability === "conflicting" || r?.mergeState === "dirty") return "conflicts" as const;
  if (s.rebaseRequired) return "rebase" as const;
  if (
    r
      ? r.requiredChecksState === "failing" ||
        (r.requiredChecksState === null && s.checksState === "failing")
      : s.checksState === "failing"
  )
    return "checks" as const;
  if (
    r
      ? r.verdicts.some(
          (v) =>
            v.state === "changes-requested" &&
            v.onHead &&
            !r.requested.some((q) => q.login === v.login),
        )
      : s.reviewDecision === "changes-requested"
  )
    return "changes" as const;
  if (
    r &&
    r.hostDecision !== "review-required" &&
    r.hostDecision !== "changes-requested" &&
    r.mergeState === "behind"
  )
    return "behind" as const;
  return null;
}

function newest<A extends { readonly login: string; readonly at?: string | undefined }>(
  list: readonly A[],
) {
  const [first] = [...list].sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
  return first && { who: first.login, more: list.length - 1, at: first.at ?? null };
}

export function reviewStatus(p: ThreadPullRequestLink): readonly ReviewStatusPart[] | null {
  const s = p.snapshot;
  const r = s?.review;
  if (!s || !r?.openThreads || s.state !== "open" || s.isDraft) return null;
  const threads: ReviewStatusPart[] = r.openThreads.count
    ? [{ kind: "threads", ...r.openThreads }]
    : [];
  const checksPassed: ReviewStatusPart[] =
    s.checksState === "passing" && r.checksSettledAt
      ? [{ kind: "checks-passed", at: r.checksSettledAt }]
      : [];
  const blocker = prBlocker(p);
  if (blocker === "changes") {
    const changes = newest(
      r.verdicts.filter(
        (v) =>
          v.state === "changes-requested" &&
          v.onHead &&
          !r.requested.some((q) => q.login === v.login),
      ),
    );
    return changes ? [{ kind: "changes", ...changes }, ...threads] : null;
  }
  if (blocker) return null;
  if (r.autoMergeEnabled || r.inMergeQueue) return null;
  const below = p.stack?.layers.findLast(
    (l, i, layers) => l.state === "open" && i < layers.findIndex((x) => x.number === p.number),
  );
  if (below) return null;
  const checksRunning =
    r.requiredChecksState === "pending" ||
    (r.requiredChecksState === null && s.checksState === "pending");
  if (
    !checksRunning &&
    (r.mergeState === "clean" || r.mergeState === "unstable" || r.mergeState === "has-hooks") &&
    (r.hostDecision === null ||
      (r.hostDecision === "approved" && r.verdicts.some((v) => v.state === "approved")))
  )
    return null;

  const requestedUsers = r.requested.filter((q) => q.kind === "user").map((q) => q.login);
  const rereview = r.verdicts
    .filter(
      (v) =>
        v.state === "dismissed" ||
        requestedUsers.includes(v.login) ||
        (v.state === "changes-requested" && !v.onHead),
    )
    .map((v) => v.login);
  const approved = r.verdicts
    .filter((v) => v.state === "approved" && !rereview.includes(v.login))
    .map((v) => v.login);
  const started = new Set([...approved, ...rereview]);
  const commented = r.commented.filter((l) => !started.has(l) && !requestedUsers.includes(l));
  const notStarted = requestedUsers.filter((l) => !started.has(l));
  const teams = r.requested.filter((q) => q.kind === "team").map((q) => q.login);

  if (
    !checksRunning &&
    !approved.length &&
    !rereview.length &&
    !commented.length &&
    !notStarted.length &&
    !teams.length
  ) {
    return [{ kind: "no-reviewers" }, ...threads, ...checksPassed];
  }

  const waitingSince = requestedUsers.length || teams.length ? r.waitingSince : null;
  const pending = Math.max(
    notStarted.length + teams.length,
    r.requestedCount -
      r.requested.filter((q) => q.kind === "bot" || rereview.includes(q.login)).length,
  );
  const requested: ReviewStatusPart[] = waitingSince
    ? [{ kind: "requested", at: waitingSince }]
    : [];
  const checksRunningPart: ReviewStatusPart[] = checksRunning ? [{ kind: "checks-running" }] : [];
  const waitingOn: ReviewStatusPart[] = pending ? [{ kind: "waiting-on", count: pending }] : [];

  if (!approved.length && !rereview.length && !commented.length) {
    if (threads.length) return [...threads, ...waitingOn, ...checksRunningPart];
    return checksRunning
      ? [...checksRunningPart, ...requested]
      : [{ kind: "not-started" }, ...requested, ...checksPassed];
  }
  const latestApproved = newest(r.verdicts.filter((v) => approved.includes(v.login)));
  return [
    ...(latestApproved ? [{ kind: "approved" as const, ...latestApproved }] : []),
    ...(rereview.length ? [{ kind: "rereview" as const, who: rereview }] : []),
    ...threads,
    ...(latestApproved || rereview.length || threads.length
      ? []
      : [{ kind: "commented" as const, who: commented }]),
    ...waitingOn,
    ...checksRunningPart,
  ];
}

export function workingDaysSince(since: string, now: number) {
  // oxlint-disable-next-line effecttsgo/global-date -- the device's local calendar, outside any Effect.
  const start = new Date(since);
  start.setHours(0, 0, 0, 0);
  // oxlint-disable-next-line effecttsgo/global-date -- the device's local calendar, outside any Effect.
  const end = new Date(now).setHours(0, 0, 0, 0);
  let days = 0;
  for (let t = start.getTime(); t < end;) {
    // oxlint-disable-next-line effecttsgo/global-date -- the device's local calendar, outside any Effect.
    const day = new Date(t);
    day.setDate(day.getDate() + 1);
    t = day.getTime();
    if (day.getDay() !== 0 && day.getDay() !== 6) days++;
  }
  return days;
}

export function isLocalToday(since: string, now: number) {
  // oxlint-disable-next-line effecttsgo/global-date -- the device's local calendar, outside any Effect.
  return new Date(since).toDateString() === new Date(now).toDateString();
}
