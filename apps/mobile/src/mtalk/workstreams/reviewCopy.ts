import {
  type ReviewPhase,
  type ReviewStatusPart,
  type Tone,
  type Workstream,
  workingDaysSince,
} from "@t3tools/client-runtime/mtalk/workstreams";
import type { WorkstreamThread } from "@t3tools/contracts";
import { part, plural, type useGT, type useMessages } from "gt-react-native";

import { relativeTime } from "../../lib/time";

export type MobileGt = ReturnType<typeof useGT>;
export type MobileMessages = ReturnType<typeof useMessages>;

export const moveTone = {
  you: "you",
  agents: "moving",
  reviewers: "review",
  parked: "done",
  done: "done",
} as const satisfies Record<Workstream["lanes"][number]["move"], Tone>;

function names(list: readonly string[], gt: MobileGt) {
  return list.length > 2
    ? gt`${{ first: list.slice(0, 2).join(", ") }} +${{ more: list.length - 2 }}`
    : list.join(", ");
}

export function reviewLabel(phase: ReviewPhase, gt: MobileGt) {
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
      if (phase.pending === null)
        return phase.checksRunning
          ? [gt`In review`, gt`Checks running`].join(" · ")
          : gt`In review`;
      const started = phase.approved.length + phase.rereview.length + phase.commented.length > 0;
      return [
        !started && phase.pending
          ? gt`0 of ${{ count: phase.pending }} started`
          : phase.notStarted.length
            ? gt`Waiting on ${{ who: names(phase.notStarted, gt) }}`
            : phase.pending
              ? gt`${{ count: phase.pending }} not started`
              : "",
        phase.approved.length ? gt`${{ who: names(phase.approved, gt) }} approved` : "",
        phase.rereview.length ? gt`Re-review: ${{ who: names(phase.rereview, gt) }}` : "",
        phase.commented.length ? gt`${{ who: names(phase.commented, gt) }} commented` : "",
        phase.checksRunning ? gt`Checks running` : "",
      ]
        .filter(Boolean)
        .join(" · ");
    }
  }
}

export function reviewStatusLabel(
  parts: readonly ReviewStatusPart[],
  gt: MobileGt,
  messages: MobileMessages,
  now: number,
) {
  const ago = (at: string) => relativeTime(at, now, messages);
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

export function reviewStatusStale(parts: readonly ReviewStatusPart[], now: number) {
  const requested = parts.find((p) => p.kind === "requested");
  return (
    parts[0]?.kind === "not-started" &&
    requested?.kind === "requested" &&
    workingDaysSince(requested.at, now) >= 2
  );
}

export function nextStepLabel(
  lane: Workstream["lanes"][number],
  gt: MobileGt,
  messages: MobileMessages,
  now: number,
) {
  const kind = lane.nextStep.kind;
  switch (kind) {
    case "answer":
      return gt`Answer`;
    case "reply":
      return gt`Reply`;
    case "restart":
      return gt`Stopped mid-run`;
    case "follow-up":
      return gt`Review blockers`;
    case "settle":
      return gt`Settle`;
    case "working":
      return lane.watched && !lane.linkedThreads.some((t) => t.working)
        ? gt`PR watch active`
        : gt`Working`;
    case "ready":
      return gt`Ready to merge`;
    case "no-reviewers":
      return gt`Add reviewers`;
    case "waiting":
      return lane.status
        ? reviewStatusLabel(lane.status, gt, messages, now)
        : lane.phase
          ? reviewLabel(lane.phase, gt)
          : gt`In review`;
    case "stacked":
      return lane.phase?.kind === "stacked"
        ? gt`Waits on #${{ number: lane.phase.below }}`
        : gt`Waiting on stack`;
    case "queued":
      return lane.phase?.kind === "queued" && lane.phase.mergeQueue
        ? gt`In merge queue`
        : gt`Auto-merge on`;
    case "draft":
      return gt`Draft PR`;
    case "snoozed":
      return gt`Snoozed`;
    case "idle":
      return gt`Idle`;
    case "done":
      return gt`Done`;
  }
}

export function threadStateLabel(t: WorkstreamThread, gt: MobileGt) {
  return t.settledAt
    ? gt`Settled`
    : t.snoozed
      ? gt`Snoozed`
      : !t.scheduled && (t.waiting || t.reply)
        ? gt`Waiting on you`
        : t.working
          ? gt`Working`
          : t.failed || t.interrupted
            ? gt`Stopped mid-run`
            : gt`Idle`;
}
