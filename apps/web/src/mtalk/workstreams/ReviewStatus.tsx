import {
  isLocalToday,
  type ReviewPhase,
  workingDaysSince,
} from "@t3tools/client-runtime/mtalk/workstreams";
import { part, plural, useGT } from "gt-react";
import {
  CheckIcon,
  HourglassIcon,
  MessageSquareIcon,
  RotateCcwIcon,
  UsersIcon,
} from "lucide-react";
import type { ReactNode } from "react";

type Gt = ReturnType<typeof useGT>;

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
export function ReviewerChips({ phase, now }: { phase: ReviewPhase; now: number }) {
  const gt = useGT();
  if (phase.kind !== "waiting" || !phase.waitingSince) return null;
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
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
      {phase.approved.map((l) => (
        <Chip
          key={`a${l}`}
          label={gt`${{ who: l }} approved`}
          icon={<CheckIcon className="size-3 text-success" />}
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
      {phase.commented.map((l) => (
        <Chip
          key={`c${l}`}
          label={gt`${{ who: l }} commented`}
          icon={<MessageSquareIcon className="size-3" />}
        >
          {l}
        </Chip>
      ))}
      {phase.notStarted.map((l) => (
        <Chip
          key={`n${l}`}
          label={gt`${{ who: l }} has not started`}
          icon={<HourglassIcon className="size-3" />}
        >
          {l}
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
      <span>
        <WaitAge since={phase.waitingSince} now={now} />
        {facts.map((f) => ` · ${f}`).join("")}
      </span>
    </div>
  );
}
