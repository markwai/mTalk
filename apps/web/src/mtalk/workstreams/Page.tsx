import { useWorkstreamDrafts } from "./actionState";
import { useWorkstreamThreadOpen } from "./chatContext";
import { WorkstreamSelect } from "./SelectBar";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { WorkstreamChat } from "./Chat";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { RelativeAge } from "./RelativeAge";
import { useWorkstreamAvailability } from "./availability";
import { WorkstreamUpdates } from "./Updates";
import { WorkstreamBrief } from "./Brief";
import {
  WorkstreamHeaderActions,
  Moves,
  BabysitPrs,
  BabysitButton,
  ThreadControls,
} from "./Actions";
import { Link, Navigate } from "@tanstack/react-router";
import { T, part, plural, useGT } from "gt-react";
import { useEffect, useState, type ReactNode } from "react";
import type { WorkstreamThread, ThreadPullRequestLink } from "@t3tools/contracts";
import {
  prKey,
  threadKey,
  readWorkstreamTag,
  reviewStatus,
  type LaneMove,
  type LaneNextStep,
  type ReviewPhase,
  type Workstream,
} from "@t3tools/client-runtime/mtalk/workstreams";
import {
  nextStepLabel,
  reviewLabel,
  ReviewerChips,
  reviewStatusLabel,
  ReviewStatusLine,
} from "./ReviewStatus";
import { useWorkstreamState } from "./state";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { Button } from "../../components/ui/button";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../../components/ui/tooltip";
import { Checkbox } from "../../components/ui/checkbox";
import { SidebarInset, SidebarTrigger } from "../../components/ui/sidebar";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useWorkstreams } from "./hooks";
import { StateDot, WorkstreamAvailability } from "./Chrome";
import { OrganizeDialog } from "./OrganizeDialog";

function Panel({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <section className="min-w-0 rounded-lg border bg-card p-4 wrap-anywhere">
      <h2 className="mb-3 text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {title}
      </h2>
      {children}
    </section>
  );
}
export function ThreadLink({
  thread,
  children,
}: {
  thread: WorkstreamThread;
  children?: ReactNode;
}) {
  const open = useWorkstreamThreadOpen();
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.threadId))}
      onClick={(e) => {
        if (open && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
          e.preventDefault();
          open(scopeThreadRef(thread.environmentId, thread.threadId));
        }
      }}
      className="hover:underline"
    >
      {children ?? thread.title}
    </Link>
  );
}
export function PrState({
  pr,
  phase = null,
  blocker = null,
}: {
  pr: ThreadPullRequestLink;
  phase?: ReviewPhase | null;
  blocker?: LaneNextStep["blocker"];
}) {
  const gt = useGT();
  const now = useWorkstreamState((st) => st.now);
  const s = pr.snapshot;
  const status = reviewStatus(pr);
  const labels = status
    ? [reviewStatusLabel(status, gt, now)]
    : phase
      ? [reviewLabel(phase, gt)]
      : !s
        ? [gt`Not loaded yet`]
        : [
            s.state === "merged"
              ? gt`Merged`
              : s.state === "closed"
                ? gt`Closed without merging`
                : s.isDraft
                  ? gt`Draft`
                  : gt`Open`,
            s.reviewDecision === "approved"
              ? gt`Approved`
              : s.reviewDecision === "changes-requested" || blocker === "changes"
                ? gt`Changes requested`
                : "",
            s.checksState === "failing" || blocker === "checks"
              ? gt`Failing checks`
              : s.checksState === "pending"
                ? gt`Checks running`
                : s.checksState === "passing"
                  ? gt`Checks passed`
                  : "",
            s.mergeability === "conflicting" || blocker === "conflicts" ? gt`Conflicts` : "",
            blocker === "behind" || blocker === "rebase" ? gt`Update branch` : "",
          ];
  return (
    <span className="text-xs text-muted-foreground">{labels.filter(Boolean).join(" · ")}</span>
  );
}
function PrRows({
  prs,
  lanes = [],
}: {
  prs: readonly ThreadPullRequestLink[];
  lanes?: readonly { key: string; pr: ThreadPullRequestLink | null; phase: ReviewPhase | null }[];
}) {
  const { now } = useWorkstreams();
  const gt = useGT();
  return (
    <div className="divide-y">
      {prs.map((p) => (
        <div
          key={`${p.host}/${p.repository}#${p.number}`}
          className="flex flex-wrap items-baseline gap-2 py-2"
        >
          <a
            href={p.url}
            target="_blank"
            rel="noreferrer"
            className="min-w-0 flex-1 text-sm hover:underline"
          >
            #{p.number} · {p.snapshot?.title ?? p.repository}
          </a>
          <PrState pr={p} phase={lanes.find((l) => l.key === prKey(p))?.phase ?? null} />
          {p.snapshot && now - Date.parse(p.snapshot.syncedAt) > 3600_000 ? (
            <span className="text-xs text-muted-foreground">{gt`Checked ${{ time: formatRelativeTimeLabel(p.snapshot.syncedAt, now) }}`}</span>
          ) : null}
        </div>
      ))}
    </div>
  );
}
function ReviewPrs({
  lanes,
}: {
  lanes: readonly { key: string; pr: ThreadPullRequestLink; phase: ReviewPhase | null }[];
}) {
  const { now } = useWorkstreams();
  return (
    <div className="divide-y">
      {lanes.map((l) => (
        <div key={l.key} className="space-y-1 py-2">
          <div className="flex flex-wrap items-baseline gap-2">
            <a
              href={l.pr.url}
              target="_blank"
              rel="noreferrer"
              className="min-w-0 flex-1 text-sm hover:underline"
            >
              #{l.pr.number} · {l.pr.snapshot?.title ?? l.pr.repository}
            </a>
            <PrState pr={l.pr} phase={l.phase} />
          </div>
          {l.phase ? (
            <ReviewerChips phase={l.phase} now={now} timed={!!reviewStatus(l.pr)} />
          ) : null}
        </div>
      ))}
    </div>
  );
}
const moveTone = {
  you: "you",
  agents: "moving",
  reviewers: "review",
  parked: "done",
  done: "done",
} as const;
function WorkstreamTally({ workstream }: { workstream: Workstream }) {
  const gt = useGT();
  const labels = {
    you: (count: number) => gt`${{ count }} yours`,
    agents: (count: number) => gt`${{ count }} with agents`,
    reviewers: (count: number) => gt`${{ count }} with reviewers`,
    parked: (count: number) => gt`${{ count }} parked`,
  };
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {(["you", "agents", "reviewers", "parked"] as const).map((move) => {
        const count = workstream.lanes.filter((l) => l.move === move).length;
        return count ? (
          <span key={move} className="inline-flex items-center gap-1">
            <StateDot tone={moveTone[move]} />
            {labels[move](count)}
          </span>
        ) : null;
      })}
    </div>
  );
}
type LaneContext = {
  now: number;
  machineLabel: (environmentId: WorkstreamThread["environmentId"]) => string;
};
function LaneThreads({
  lane,
  name,
  now,
  machineLabel,
}: {
  lane: Workstream["lanes"][number];
  name: string;
} & LaneContext) {
  const gt = useGT();
  const [moving, setMoving] = useState<readonly WorkstreamThread[] | null>(null);
  return (
    <>
      {lane.threads.map((t) => {
        const state = t.settledAt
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
        return (
          <div
            key={threadKey(t)}
            className="mt-2 flex flex-wrap items-center justify-between gap-x-2 border-t border-dashed pt-2 text-xs text-muted-foreground"
          >
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span className="min-w-0 break-words text-foreground">
                <ThreadLink thread={t} />
              </span>
              <span>
                {machineLabel(t.environmentId)} · {state} ·{" "}
                <time dateTime={t.updatedAt}>{formatRelativeTimeLabel(t.updatedAt, now)}</time>
              </span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1">
              <ThreadControls thread={t} name={name} />
              <MoveButton thread={t} selectable={false} onClick={() => setMoving([t])} />
            </div>
          </div>
        );
      })}
      {moving ? <OrganizeDialog threads={moving} close={() => setMoving(null)} /> : null}
    </>
  );
}
function LaneRow({
  lane,
  workstream,
  actionable,
  now,
  machineLabel,
}: {
  lane: Workstream["lanes"][number];
  workstream: Workstream;
  actionable: readonly WorkstreamThread[];
} & LaneContext) {
  const gt = useGT();
  const steps = [
    gt`Investigate`,
    gt`Dive`,
    gt`Architect`,
    gt`Full send`,
    gt`Babysit`,
    gt({ context: "workstream step: waiting on human reviewers" })`Review`,
    gt`Follow-ups`,
  ];
  const borders = {
    you: "border-l-warning",
    agents: "border-l-success",
    reviewers: "border-l-info",
    parked: "border-l-border",
    done: "border-l-border",
  };
  const next = lane.nextStep.kind;
  const highlighted = useWorkstreamDrafts(
    (st) => !!st.highlight && lane.threads.some((t) => threadKey(t) === st.highlight?.key),
  );
  const showNextStep = next !== "waiting" && next !== "babysit" && next !== "idle";
  return (
    <article
      data-thread-key={lane.threads.map(threadKey).join(" ")}
      data-highlighted={highlighted ? "true" : undefined}
      className={`min-w-0 rounded-lg border border-l-2 bg-card p-3 transition-shadow duration-1000 motion-reduce:transition-none data-[highlighted=true]:ring-2 data-[highlighted=true]:ring-primary ${borders[lane.move]}`}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 flex-1 text-sm">
          <Tooltip>
            <TooltipTrigger render={<span className="block truncate" />}>
              {lane.title}
            </TooltipTrigger>
            <TooltipPopup>{lane.title}</TooltipPopup>
          </Tooltip>
        </span>
        {lane.pr ? (
          <a
            href={lane.pr.url}
            target="_blank"
            rel="noreferrer"
            className="shrink-0 text-xs text-muted-foreground hover:underline"
          >
            #{lane.pr.number}
          </a>
        ) : null}
        <span className="inline-flex items-center gap-1.5 text-3xs text-muted-foreground">
          {steps[lane.step]}
          <span
            role="img"
            aria-label={steps[lane.step]}
            className="inline-flex items-center gap-0.5"
          >
            {steps.map((step, i) => (
              <span
                key={step}
                className={`rounded-full ${i === lane.step ? "size-1.5 bg-foreground" : "size-1 bg-muted-foreground/40"}`}
              />
            ))}
          </span>
        </span>
      </div>
      {showNextStep || (lane.pr && (next === "babysit" || !lane.pr.snapshot)) ? (
        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
          {showNextStep ? (
            <span className={lane.move === "you" ? "font-medium" : "text-muted-foreground"}>
              {nextStepLabel(lane, gt, now)}
            </span>
          ) : null}
          {next === "ready" &&
          (lane.pr?.snapshot?.checksState === "passing" ||
            lane.pr?.snapshot?.review?.requiredChecksState === "passing") ? (
            <span className="text-muted-foreground">{gt`Checks passed`}</span>
          ) : null}
          {lane.pr && next === "ready" ? (
            <Button
              size="sm"
              variant="outline"
              render={<a href={lane.pr.url} target="_blank" rel="noreferrer" />}
            >
              <T>Open PR</T>
            </Button>
          ) : null}
          {next === "babysit" && lane.pr ? (
            <>
              <PrState pr={lane.pr} blocker={lane.nextStep.blocker} />
              <BabysitButton pr={lane.pr} workstream={workstream} />
            </>
          ) : null}
          {lane.pr && !lane.pr.snapshot ? <PrState pr={lane.pr} /> : null}
        </div>
      ) : null}
      {lane.status && next !== "no-reviewers" && next !== "babysit" ? (
        <p className="mt-1 text-xs">
          <ReviewStatusLine parts={lane.status} now={now} />
        </p>
      ) : null}
      {lane.phase ? <ReviewerChips phase={lane.phase} now={now} timed={!!lane.status} /> : null}
      {next === "waiting" &&
      lane.phase?.kind === "waiting" &&
      !lane.phase.waitingSince &&
      !lane.phase.notStarted.length &&
      !lane.phase.rereview.length &&
      !lane.phase.teams.length &&
      !lane.phase.approved.length &&
      !lane.phase.commented.length ? (
        <p className="text-xs text-muted-foreground">{reviewLabel(lane.phase, gt)}</p>
      ) : null}
      {actionable.length && lane.move === "you" ? (
        <div className="mt-2">
          <Moves threads={actionable} name={workstream.name} compact />
        </div>
      ) : null}
      <LaneThreads lane={lane} name={workstream.name} now={now} machineLabel={machineLabel} />
    </article>
  );
}
function cardedThreadKeys(workstream: Workstream) {
  return new Set(
    workstream.lanes
      .filter((l) => l.move === "you")
      .flatMap((l) => l.actionThreads)
      .filter(
        (t) =>
          !t.scheduled &&
          !t.settledAt &&
          !t.snoozed &&
          (t.waiting || t.reply || t.failed || t.interrupted),
      )
      .map(threadKey),
  );
}
function MoveGroups({ workstream }: { workstream: Workstream }) {
  const gt = useGT();
  const { now, environments } = useWorkstreams();
  const [doneOpen, setDoneOpen] = useState(false);
  const machineLabel = (environmentId: WorkstreamThread["environmentId"]) =>
    environments.presentationById.get(environmentId)?.entry.target.label ?? gt`Unknown machine`;
  const shownCards = new Set<string>();
  const cardsByLane = new Map<string, WorkstreamThread[]>();
  for (const lane of workstream.lanes) {
    if (lane.move !== "you") continue;
    const actionable = lane.actionThreads.filter((t) => {
      if (
        t.scheduled ||
        t.settledAt ||
        t.snoozed ||
        !(t.waiting || t.reply || t.failed || t.interrupted) ||
        shownCards.has(threadKey(t))
      )
        return false;
      shownCards.add(threadKey(t));
      return true;
    });
    cardsByLane.set(lane.key, actionable);
  }
  const labels = {
    you: gt`Your move`,
    agents: gt`Agents working`,
    reviewers: gt`Waiting on reviewers`,
    parked: gt`Parked`,
  };
  const done = workstream.lanes.filter((l) => l.move === "done");
  const merged = done.filter((l) => l.pr?.snapshot?.state === "merged").length;
  const closed = done.filter((l) => l.pr?.snapshot?.state === "closed").length;
  const settled = done
    .filter((l) => !l.pr?.snapshot)
    .flatMap((l) => l.threads)
    .filter((t) => !t.scheduled && t.settledAt).length;
  const summary = [
    merged
      ? gt`${plural({ count: merged }, { one: part`${{ count: merged }} merged PR`, other: part`${{ count: merged }} merged PRs` })}`
      : "",
    closed
      ? gt`${plural({ count: closed }, { one: part`${{ count: closed }} closed PR`, other: part`${{ count: closed }} closed PRs` })}`
      : "",
    settled
      ? gt`${plural({ count: settled }, { one: part`${{ count: settled }} settled thread`, other: part`${{ count: settled }} settled threads` })}`
      : "",
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <div className="space-y-5">
      {(["you", "agents", "reviewers", "parked"] satisfies LaneMove[]).map((move) => {
        const lanes = workstream.lanes.filter((l) => l.move === move);
        return lanes.length ? (
          <section key={move} className="space-y-2">
            <h2 className="flex flex-wrap items-center gap-2 text-xs font-medium text-muted-foreground">
              <StateDot tone={moveTone[move]} />
              {labels[move]} · {lanes.length}
              {move === "parked" ? <span className="font-normal">{gt`Nobody's move`}</span> : null}
            </h2>
            {lanes.map((lane) => (
              <LaneRow
                key={lane.key}
                lane={lane}
                workstream={workstream}
                actionable={cardsByLane.get(lane.key) ?? []}
                now={now}
                machineLabel={machineLabel}
              />
            ))}
          </section>
        ) : null;
      })}
      {done.length ? (
        <details
          className="space-y-2"
          open={doneOpen}
          onToggle={(event) => setDoneOpen(event.currentTarget.open)}
        >
          <summary className="cursor-pointer text-xs text-muted-foreground">
            {summary ? gt`Done · ${{ summary }}` : gt`Done`}
          </summary>
          {doneOpen
            ? done.map((lane) => (
                <LaneRow
                  key={lane.key}
                  lane={lane}
                  workstream={workstream}
                  actionable={[]}
                  now={now}
                  machineLabel={machineLabel}
                />
              ))
            : null}
        </details>
      ) : null}
      {!workstream.lanes.some((l) => l.move === "you" || l.move === "agents") ? (
        <p className="text-xs text-muted-foreground">
          <T>Nothing here is your move or your agents' move.</T>
        </p>
      ) : null}
    </div>
  );
}
function ThreadRows({
  threads,
  selectable = false,
}: {
  threads: readonly WorkstreamThread[];
  selectable?: boolean;
}) {
  const data = useWorkstreams();
  const gt = useGT();
  const selected = useThreadSelectionStore((s) => s.selectedThreadKeys);
  const [moving, setMoving] = useState<readonly WorkstreamThread[] | null>(null);
  return (
    <>
      <div className="divide-y">
        {threads.map((t) => {
          const placement = data.status?.placements.find(
            (p) => threadKey(p) === threadKey(t) && p.name === readWorkstreamTag(t.tags),
          );
          const via = placement?.via
            ? data.threads.find((t) => threadKey(t) === threadKey(placement.via!))
            : undefined;
          const shared = via
            ? t.pullRequests.find((p) =>
                via.pullRequests.some(
                  (q) =>
                    q.host === p.host && q.repository === p.repository && q.number === p.number,
                ),
              )
            : undefined;
          const reason = t.tags.some((tag) => tag.startsWith("ws:"))
            ? readWorkstreamTag(t.tags) === null
              ? gt`You removed it`
              : gt`You added it`
            : placement?.reason === "model"
              ? gt`Sorted by ${{ model: placement.model }}`
              : placement?.reason === "rule"
                ? placement.rule === "branch"
                  ? gt`Same branch`
                  : placement.rule === "pr" && shared
                    ? gt`Shares #${{ number: shared.number }}`
                    : placement.rule === "launch" && via && (!via.excluded || via.movedAway)
                      ? gt`Launched by ${{ title: via.title }}`
                      : gt`Sorted automatically`
                : typeof readWorkstreamTag(t.tags) === "string"
                  ? gt`Sorted automatically`
                  : gt`Ungrouped`;
          return (
            <div
              key={threadKey(t)}
              className="flex flex-wrap items-center gap-2 py-2 data-[offline=true]:opacity-50"
              data-offline={
                data.environments.presentationById.get(t.environmentId)?.connection.phase !==
                  "connected" || undefined
              }
            >
              {selectable ? (
                <Checkbox
                  aria-label={gt`Select ${{ title: t.title }}`}
                  checked={selected.has(
                    scopedThreadKey(scopeThreadRef(t.environmentId, t.threadId)),
                  )}
                  onCheckedChange={() =>
                    useThreadSelectionStore
                      .getState()
                      .toggleThread(scopedThreadKey(scopeThreadRef(t.environmentId, t.threadId)))
                  }
                />
              ) : null}
              <div className="min-w-0 flex-1 text-sm">
                <ThreadLink thread={t} />
                <p className="text-xs text-muted-foreground">
                  {data.environments.presentationById.get(t.environmentId)?.entry.target.label ??
                    gt`Unknown machine`}{" "}
                  · {reason}
                  {t.snoozed ? ` · ${gt`Snoozed`}` : ""} · <RelativeAge time={t.updatedAt} />
                </p>
              </div>
              <ThreadControls thread={t} />
              <MoveButton thread={t} selectable={selectable} onClick={() => setMoving([t])} />
            </div>
          );
        })}
      </div>
      {moving ? (
        <OrganizeDialog
          threads={moving}
          close={() => {
            setMoving(null);
            useThreadSelectionStore.getState().clearSelection();
          }}
        />
      ) : null}
    </>
  );
}
function MoveButton({
  thread,
  selectable,
  onClick,
}: {
  thread: WorkstreamThread;
  selectable: boolean;
  onClick: () => void;
}) {
  const a = useWorkstreamAvailability(thread.environmentId);
  const gt = useGT();
  return (
    <span aria-description={a.reason ?? undefined}>
      <Button size="sm" variant="ghost" disabled={!a.canOperate} onClick={onClick}>
        {selectable ? gt`Add to workstream` : gt`Move`}
      </Button>
    </span>
  );
}
export function WorkstreamPage({
  name,
  ungrouped = false,
}: {
  name?: string;
  ungrouped?: boolean;
}) {
  const data = useWorkstreams();
  const gt = useGT();
  const [rename, setRename] = useState<readonly WorkstreamThread[] | null>(null);
  const w = data.workstreams.find((w) => w.name === name);
  const title = name ?? (ungrouped ? gt`Ungrouped threads` : gt`Needs you`);
  if (!data.enabled) return <Navigate to="/" replace />;
  return (
    <SidebarInset className="h-dvh min-h-0 min-w-0 overflow-hidden">
      <header className="flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
        <SidebarTrigger />
        <h1 className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</h1>
        {w ? (
          <div className="order-last w-full md:order-none md:w-auto">
            <WorkstreamTally workstream={w} />
          </div>
        ) : null}
        {w ? <WorkstreamHeaderActions workstream={w} /> : null}
        {w ? (
          <Button
            size="sm"
            variant="outline"
            disabled={!w.lead?.automaticEligible && !w.threads.some((t) => t.automaticEligible)}
            onClick={() => setRename(w.threads)}
          >
            <T>Rename</T>
          </Button>
        ) : null}
      </header>
      {name && w ? (
        <WorkstreamChat
          key={name}
          workstream={w}
          overview={<WorkstreamOverview workstream={w} />}
        />
      ) : (
        <div className="min-h-0 flex-1 overflow-auto p-4">
          {ungrouped ? <WorkstreamSelect /> : null}
          <WorkstreamAvailability />
          {name ? (
            <Panel title={gt`Workstream unavailable`}>
              <T>Not found among loaded threads.</T>
            </Panel>
          ) : ungrouped ? (
            <>
              {data.ungroupedInReview.length ? (
                <Panel title={gt`PRs in review`}>
                  <ReviewPrs lanes={data.ungroupedInReview} />
                </Panel>
              ) : null}
              <Panel title={gt`Work`}>
                <ThreadRows selectable threads={data.ungrouped.filter((t) => !t.personal)} />
              </Panel>
              <Panel title={gt`Personal chats`}>
                <ThreadRows selectable threads={data.ungrouped.filter((t) => t.personal)} />
              </Panel>
            </>
          ) : (
            <>
              <Panel title={gt`Threads waiting on you`}>
                <Moves threads={data.needsYou} />
              </Panel>
              {data.needsYouPrs.length ? (
                <Panel title={gt`PRs ready for you`}>
                  <PrRows prs={data.needsYouPrs.map((l) => l.pr)} lanes={data.needsYouPrs} />
                </Panel>
              ) : null}
              <Panel title={gt`Your PRs nobody is working on`}>
                <BabysitPrs />
              </Panel>
            </>
          )}
        </div>
      )}
      {rename && name ? (
        <OrganizeDialog threads={rename} rename={name} close={() => setRename(null)} />
      ) : null}
    </SidebarInset>
  );
}

function WorkstreamOverview({ workstream: w }: { workstream: Workstream }) {
  const { digests } = useWorkstreams();
  const highlight = useWorkstreamDrafts((s) => s.highlight);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reveal the destination of a send from this device, then let its ring fade after a few seconds
  useEffect(() => {
    if (!highlight) return;
    document
      .querySelector(`article[data-thread-key~="${CSS.escape(highlight.key)}"]`)
      ?.scrollIntoView({ block: "nearest" });
    const timer = setTimeout(() => {
      if (useWorkstreamDrafts.getState().highlight?.sendId === highlight.sendId)
        useWorkstreamDrafts.setState({ highlight: null });
    }, 4000);
    return () => clearTimeout(timer);
  }, [highlight]);
  return (
    <div className="mx-auto w-full max-w-4xl space-y-4 p-4">
      <WorkstreamAvailability />
      <WorkstreamBrief key={w.name} workstream={w} />
      <WorkstreamUpdates
        name={w.name}
        threads={w.threads}
        digests={digests}
        carded={cardedThreadKeys(w)}
      />
      <MoveGroups workstream={w} />
    </div>
  );
}
