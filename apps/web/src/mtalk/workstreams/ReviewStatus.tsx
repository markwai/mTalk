import {
  isLocalToday,
  type ReviewPhase,
  type ReviewStatusPart,
  type Workstream,
  workingDaysSince,
} from "@t3tools/client-runtime/mtalk/workstreams";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { part, plural, useGT } from "gt-react";
import {
  CheckIcon,
  HourglassIcon,
  MessageSquareIcon,
  RotateCcwIcon,
  UsersIcon,
} from "lucide-react";
import type { ReactNode } from "react";

export type Gt = ReturnType<typeof useGT>;

function names(list: readonly string[], gt: Gt) {
  return list.length > 2
    ? gt`${{ first: list.slice(0, 2).join(", ") }} +${{ more: list.length - 2 }}`
    : list.join(", ");
}

/** Counts lead so a two-line clamp keeps the fact that decides wait versus nudge. */
export function reviewLabel(phase: ReviewPhase, gt: Gt) {
  switch (phase.kind) {
    case "ready":
      return gt`Ready to merge`;
    case "no-reviewers":
      return gt`No reviewers requested`;
    case "queued":
      return phase.mergeQueue ? gt`In merge queue` : gt`Auto-merge on`;
    case "stacked":
      return gt`Waits on #${{ number: phase.below }}`;
    case "waiting": {
      if (!phase.waitingSince) return gt`In review`;
      const started = phase.approved.length + phase.rereview.length + phase.commented.length > 0;
      return [
        !started
          ? gt`0 of ${{ count: phase.pending }} started`
          : phase.notStarted.length
            ? gt`Waiting on ${{ who: names(phase.notStarted, gt) }}`
            : phase.pending
              ? gt`${{ count: phase.pending }} not started`
              : "",
        phase.approved.length ? gt`${{ who: names(phase.approved, gt) }} approved` : "",
        phase.rereview.length ? gt`Re-review: ${{ who: names(phase.rereview, gt) }}` : "",
        phase.commented.length ? gt`${{ who: names(phase.commented, gt) }} commented` : "",
      ]
        .filter(Boolean)
        .join(" · ");
    }
  }
}

/** The review status line: each fact in order, with its age where the host gave a time. */
export function reviewStatusLabel(parts: readonly ReviewStatusPart[], gt: Gt, now: number) {
  const ago = (at: string) => formatRelativeTimeLabel(at, now);
  const lead = (p: { readonly who: string; readonly more: number }) =>
    p.more ? gt`${{ first: p.who }} +${{ more: p.more }}` : p.who;
  return parts
    .flatMap((p) => {
      switch (p.kind) {
        case "changes":
          return p.at
            ? gt`${{ who: lead(p) }} requested changes ${{ age: ago(p.at) }}`
            : gt`${{ who: lead(p) }} requested changes`;
        case "approved":
          return p.at
            ? gt`Approved by ${{ who: lead(p) }} ${{ age: ago(p.at) }}`
            : gt`Approved by ${{ who: lead(p) }}`;
        case "rereview":
          return gt`Re-review: ${{ who: names(p.who, gt) }}`;
        case "commented":
          return gt`${{ who: names(p.who, gt) }} commented`;
        case "threads":
          return [
            gt`${plural(
              { count: p.count },
              {
                one: part`${{ count: p.count }} thread open`,
                other: part`${{ count: p.count }} threads open`,
              },
            )}`,
            p.lastReplyAt ? gt`last reply ${{ age: ago(p.lastReplyAt) }}` : "",
          ];
        case "waiting-on":
          return gt`waiting on ${{ count: p.count }}`;
        case "not-started":
          return gt`No one has started`;
        case "no-reviewers":
          return gt`No reviewers requested`;
        case "checks-running":
          return gt`Checks running`;
        case "requested":
          return gt`requested ${{ age: ago(p.at) }}`;
        case "checks-passed":
          return gt`checks passed ${{ age: ago(p.at) }}`;
      }
    })
    .filter(Boolean)
    .join(" · ");
}

/** The line already says when review was requested, so the wait age would repeat it. */
export function statusTimed(parts: readonly ReviewStatusPart[] | null) {
  return !!parts?.some((p) => p.kind === "requested");
}

/** Nobody has picked it up for two working days, so it reads as a warning. */
export function reviewStatusStale(parts: readonly ReviewStatusPart[], now: number) {
  const requested = parts.find((p) => p.kind === "requested");
  return (
    parts[0]?.kind === "not-started" &&
    requested?.kind === "requested" &&
    workingDaysSince(requested.at, now) >= 2
  );
}

export function ReviewStatusLine({
  parts,
  now,
  className = "",
}: {
  parts: readonly ReviewStatusPart[];
  now: number;
  className?: string;
}) {
  const gt = useGT();
  return (
    <span
      className={`${className} ${reviewStatusStale(parts, now) ? "text-warning" : "text-muted-foreground"}`}
    >
      {reviewStatusLabel(parts, gt, now)}
    </span>
  );
}

export function nextStepLabel(
  lane: Workstream["lanes"][number],
  gt: Gt,
  now: number,
  target = false,
) {
  const kind = lane.nextStep.kind;
  const label =
    kind === "answer"
      ? gt`Answer`
      : kind === "reply"
        ? gt`Reply`
        : kind === "restart"
          ? gt`Stopped mid-run`
          : kind === "babysit"
            ? gt`Start babysit`
            : kind === "settle"
              ? gt`Settle`
              : kind === "working"
                ? lane.nextStep.blocker === "checks"
                  ? gt`Fixing failing checks`
                  : lane.nextStep.blocker === "changes"
                    ? gt`Addressing review feedback`
                    : lane.nextStep.blocker === "conflicts"
                      ? gt`Resolving conflicts`
                      : lane.nextStep.blocker === "rebase" || lane.nextStep.blocker === "behind"
                        ? gt`Updating branch`
                        : gt`Agent working`
                : kind === "draft"
                  ? gt`Draft`
                  : kind === "snoozed"
                    ? gt`Snoozed`
                    : kind === "idle"
                      ? gt`Nobody's move`
                      : kind === "done"
                        ? gt`Done`
                        : lane.status
                          ? reviewStatusLabel(lane.status, gt, now)
                          : lane.phase
                            ? reviewLabel(lane.phase, gt)
                            : lane.title;
  if (!target) return label;
  if (lane.pr) return gt`${{ label }} · #${{ number: lane.pr.number }}`;
  return gt`${{ label }} · ${{ title: lane.title }}`;
}

export function WaitAge({
  since,
  now,
  compact = false,
}: {
  since: string | null;
  now: number;
  compact?: boolean;
}) {
  const gt = useGT();
  if (!since) return null;
  const days = workingDaysSince(since, now);
  return (
    <span className={days >= 2 ? "text-warning" : undefined}>
      {days
        ? gt`${{ days }}d waiting`
        : !isLocalToday(since, now)
          ? gt`under 1d waiting`
          : compact
            ? gt({ context: "review wait started today" })`today`
            : gt`waiting since today`}
    </span>
  );
}

function Chip({ icon, label, children }: { icon: ReactNode; label: string; children: ReactNode }) {
  return (
    <span
      aria-label={label}
      className="inline-flex items-center gap-1 rounded-md bg-secondary px-1.5 py-0.5"
    >
      {icon}
      {children}
    </span>
  );
}

/** Who stands where on one pull request; non-teammates are only counted. */
export function ReviewerChips({
  phase: given,
  now,
  status = null,
}: {
  phase: ReviewPhase;
  now: number;
  /** The row's status line; facts it already says are not repeated. */
  status?: readonly ReviewStatusPart[] | null;
}) {
  const gt = useGT();
  if (given.kind !== "waiting") return null;
  const phase = {
    ...given,
    waitingSince: statusTimed(status) ? null : given.waitingSince,
    checksRunning: given.checksRunning && !status?.some((p) => p.kind === "checks-running"),
  };
  const shown = phase.notStarted.length + phase.teams.length;
  const facts = [
    phase.pending > shown ? gt`+${{ count: phase.pending - shown }} more requested` : "",
    phase.others
      ? gt`${plural(
          { count: phase.others },
          {
            one: part`+${{ count: phase.others }} other reviewer`,
            other: part`+${{ count: phase.others }} other reviewers`,
          },
        )}`
      : "",
    phase.watched ? gt`Babysitter watching` : "",
    phase.checksRunning ? gt`Checks running` : "",
    phase.optionalFailing ? gt`Optional check failing` : "",
  ].filter(Boolean);
  if (
    !phase.notStarted.length &&
    !phase.rereview.length &&
    !phase.teams.length &&
    !phase.approved.length &&
    !phase.commented.length &&
    !phase.waitingSince &&
    !facts.length
  )
    return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
      {phase.notStarted.length || phase.rereview.length || phase.teams.length ? (
        <span>{gt`Waiting on`}</span>
      ) : null}
      {phase.notStarted.map((l) => (
        <Chip
          key={`n${l}`}
          label={gt`${{ who: l }} has not started`}
          icon={<HourglassIcon className="size-3" />}
        >
          {l}
        </Chip>
      ))}
      {phase.rereview.map((l) => (
        <Chip
          key={`r${l}`}
          label={gt`Re-review: ${{ who: l }}`}
          icon={<RotateCcwIcon className="size-3 text-warning" />}
        >
          {gt`${{ who: l }} · re-review`}
        </Chip>
      ))}
      {phase.teams.map((l) => (
        <Chip
          key={`t${l}`}
          label={gt`Team ${{ who: l }} has not started`}
          icon={<UsersIcon className="size-3" />}
        >
          {l}
        </Chip>
      ))}
      {phase.approved.length || phase.commented.length ? <span>{gt`Done`}</span> : null}
      {phase.approved.map((l) => (
        <Chip
          key={`a${l}`}
          label={gt`${{ who: l }} approved`}
          icon={<CheckIcon className="size-3 text-success" />}
        >
          {l}
        </Chip>
      ))}
      {phase.commented.map((l) => (
        <Chip
          key={`c${l}`}
          label={gt`${{ who: l }} commented`}
          icon={<MessageSquareIcon className="size-3" />}
        >
          {l}
        </Chip>
      ))}
      {phase.waitingSince || facts.length ? (
        <span>
          <WaitAge since={phase.waitingSince} now={now} />
          {phase.waitingSince && facts.length ? " · " : ""}
          {facts.join(" · ")}
        </span>
      ) : null}
    </div>
  );
}
