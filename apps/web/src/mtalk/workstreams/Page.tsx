import { useWorkstreamThreadOpen } from "./chatContext";
import { WorkstreamSelect } from "./SelectBar";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { WorkstreamChat } from "./Chat";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { RelativeAge } from "./RelativeAge";
import { useWorkstreamAvailability } from "./availability";
import { WorkstreamBrief } from "./Brief";
import { WorkstreamHeaderActions, Moves, BabysitPrs, ThreadControls } from "./Actions";
import { Link, Navigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useState, type ReactNode } from "react";
import type { WorkstreamThread, ThreadPullRequestLink } from "@t3tools/contracts";
import {
  prKey,
  threadKey,
  readWorkstreamTag,
  type ReviewPhase,
  type Workstream,
} from "@t3tools/client-runtime/mtalk/workstreams";
import { reviewLabel, ReviewerChips } from "./ReviewStatus";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { SidebarInset, SidebarTrigger } from "../../components/ui/sidebar";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useWorkstreams } from "./hooks";
import { StateDot, WorkstreamAvailability } from "./Chrome";
import { OrganizeDialog } from "./OrganizeDialog";

export function Panel({ title, children }: { title: ReactNode; children: ReactNode }) {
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
}: {
  pr: ThreadPullRequestLink;
  phase?: ReviewPhase | null;
}) {
  const gt = useGT();
  const s = pr.snapshot;
  const labels = phase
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
            : s.reviewDecision === "changes-requested"
              ? gt`Changes requested`
              : "",
          s.checksState === "failing"
            ? gt`Failing checks`
            : s.checksState === "pending"
              ? gt`Checks running`
              : s.checksState === "passing"
                ? gt`Checks passed`
                : "",
          s.mergeability === "conflicting" ? gt`Conflicts` : "",
        ];
  return (
    <span className="text-xs text-muted-foreground">{labels.filter(Boolean).join(" · ")}</span>
  );
}
function PrRows({
  prs,
  automation = [],
  lanes = [],
}: {
  prs: readonly ThreadPullRequestLink[];
  automation?: readonly WorkstreamThread[];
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
          {automation
            .filter((t) =>
              t.pullRequests.some(
                (q) => q.host === p.host && q.repository === p.repository && q.number === p.number,
              ),
            )
            .map((t) => (
              <span key={threadKey(t)} className="w-full text-xs text-muted-foreground">
                <ThreadLink thread={t}>{gt`Automation: ${{ title: t.title }}`}</ThreadLink>
              </span>
            ))}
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
          {l.phase ? <ReviewerChips phase={l.phase} now={now} /> : null}
        </div>
      ))}
    </div>
  );
}
function Lanes({ workstream }: { workstream: Workstream }) {
  const gt = useGT();
  const { now } = useWorkstreams();
  const [all, setAll] = useState(false);
  const steps = [
    gt`Investigate`,
    gt`Dive`,
    gt`Architect`,
    gt`Full send`,
    gt`Babysit`,
    gt({ context: "workstream step: waiting on human reviewers" })`Review`,
    gt`Follow-ups`,
  ];
  const laneColors = {
    you: "text-warning",
    blocked: "text-destructive",
    moving: "text-success",
    review: "text-info",
    idle: "text-info",
    done: "text-muted-foreground",
  };
  const tones = {
    you: gt`Waiting on you`,
    blocked: gt`Blocked`,
    moving: gt`Moving`,
    review: gt`With reviewers`,
    idle: gt`Idle`,
    done: gt`Done`,
  };
  return (
    <Panel title={gt`Where it is`}>
      <div className="grid grid-cols-7 gap-2 text-center text-3xs text-muted-foreground">
        {steps.map((s) => (
          <span key={s} className="truncate" aria-label={s}>
            {s}
          </span>
        ))}
      </div>
      <div className="divide-y">
        {workstream.lanes.slice(0, all ? undefined : 8).map((lane) => (
          <div key={lane.key} className="py-3">
            <div className="flex items-center gap-2 text-sm">
              <StateDot tone={lane.tone} />
              <span>{lane.title}</span>
              {lane.pr ? (
                <a
                  href={lane.pr.url}
                  target="_blank"
                  rel="noreferrer"
                  className="shrink-0 text-xs whitespace-nowrap text-muted-foreground"
                >
                  #{lane.pr.number}
                </a>
              ) : null}
            </div>
            <div
              className="my-2 grid grid-cols-7"
              role="img"
              aria-label={`${lane.title}: ${steps[lane.step]}, ${tones[lane.tone]}`}
            >
              {steps.map((s, i) => (
                <div key={s} className="relative flex h-5 items-center justify-center">
                  <span className="absolute inset-x-0 top-1/2 border-t border-border" />
                  <span
                    className={`relative z-1 rounded-full ${i === lane.step ? `size-3 border-2 border-current bg-card ${laneColors[lane.tone]}` : "size-1.5 bg-muted-foreground/40"}`}
                  />
                  {i === lane.step ? (
                    <span className="absolute top-5 text-3xs text-muted-foreground">
                      {tones[lane.tone]}
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
            {lane.phase ? (
              <div className="mt-4 space-y-1">
                {lane.phase.kind === "waiting" && lane.phase.waitingSince ? null : (
                  <p className="text-xs text-muted-foreground">{reviewLabel(lane.phase, gt)}</p>
                )}
                <ReviewerChips phase={lane.phase} now={now} />
              </div>
            ) : null}
          </div>
        ))}
      </div>
      {!all && workstream.lanes.length > 8 ? (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setAll(true)}
        >{gt`Show ${{ count: workstream.lanes.length - 8 }} more`}</Button>
      ) : null}
    </Panel>
  );
}
function ThreadRows({
  threads,
  selectable = false,
  name,
}: {
  threads: readonly WorkstreamThread[];
  selectable?: boolean;
  name?: string;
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
              <ThreadControls thread={t} {...(name ? { name } : {})} />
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
function Recent({ workstream }: { workstream: Workstream }) {
  const events = [
    ...workstream.threads.map((t) => ({ key: threadKey(t), title: t.title, time: t.updatedAt })),
    ...workstream.prs.map((p) => ({
      key: p.url,
      title: `#${p.number} ${p.snapshot?.title ?? ""}`,
      time: p.snapshot?.updatedAt ?? p.linkedAt,
    })),
  ].sort((a, b) => b.time.localeCompare(a.time));
  return (
    <Panel title={<T>Recent</T>}>
      <ul>
        {events.slice(0, 12).map((e) => (
          <li key={e.key} className="flex gap-3 py-1 text-xs">
            <span className="shrink-0 text-muted-foreground">
              <RelativeAge time={e.time} />
            </span>
            <span>{e.title}</span>
          </li>
        ))}
      </ul>
    </Panel>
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
      <header className="flex min-h-12 shrink-0 items-center gap-2 border-b px-3">
        <SidebarTrigger />
        <h1 className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</h1>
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
  const gt = useGT();
  return (
    <div className="space-y-4 p-4">
      <WorkstreamAvailability />
      <WorkstreamBrief key={w.name} workstream={w} />
      {w.lanes.length ? <Lanes workstream={w} /> : null}
      <Panel title={gt`To pick it back up`}>
        <Moves threads={w.threads} name={w.name} />
        <BabysitPrs workstream={w} />
      </Panel>
      {w.prs.length ? (
        <Panel title={gt`PRs`}>
          <PrRows prs={w.prs} automation={w.automation} lanes={w.lanes} />
        </Panel>
      ) : null}
      <Panel title={gt`Threads`}>
        <ThreadRows threads={w.threads} name={w.name} />
      </Panel>
      <Recent workstream={w} />
    </div>
  );
}
