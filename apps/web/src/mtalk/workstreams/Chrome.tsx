import { OrganizeDialog } from "./OrganizeDialog";
import { WorkstreamGatherDialog } from "./SelectBar";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isThreadRoutePathname } from "../../threadRoutes";
import { useWorkstreamWriteAccess } from "./availability";
import { OrganizerSettings } from "./OrganizerSettings";
import { RelativeAge } from "./RelativeAge";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { Link, useNavigate, useLocation } from "@tanstack/react-router";
import { T, part, plural, useGT } from "gt-react";
import { useState } from "react";
import { SquarePenIcon } from "lucide-react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { SidebarContent, SidebarGroup, useSidebarMobile } from "../../components/ui/sidebar";
import { useUiStateStore, persistState } from "../../uiStateStore";
import { useWorkstreams } from "./hooks";
import { PendingDraftTags } from "./PendingDraftTags";
import { WorkstreamEngine } from "./Engine";
import {
  manualCandidates,
  type ReviewPhase,
  type ReviewStatusPart,
  type Tone,
  type Workstream,
} from "@t3tools/client-runtime/mtalk/workstreams";
import type { ThreadPullRequestLink, WorkstreamThread } from "@t3tools/contracts";
import {
  type Gt,
  nextStepLabel,
  reviewLabel,
  reviewStatusLabel,
  reviewStatusStale,
  statusTimed,
  WaitAge,
} from "./ReviewStatus";
function setSidebarView(sidebarView: "threads" | "workstreams") {
  useUiStateStore.setState({ sidebarView });
  persistState(useUiStateStore.getState());
}
const toneClasses: Record<Tone, string> = {
  you: "bg-warning",
  blocked: "bg-destructive",
  moving: "bg-success",
  // A ring, not a fill: at 8px a second blue fill reads the same as idle.
  review: "border-[1.5px] border-info",
  idle: "bg-info",
  done: "bg-muted-foreground",
};
export function StateDot({ tone }: { tone: Tone }) {
  return (
    <span
      aria-hidden
      className={`inline-block size-2 shrink-0 rounded-full ${toneClasses[tone]}`}
    />
  );
}
export const moveTone = {
  you: "you",
  agents: "moving",
  reviewers: "review",
  parked: "done",
  done: "done",
} as const;
export function WorkstreamTally({ workstream }: { workstream: Workstream }) {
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
export function threadStateLabel(t: WorkstreamThread, gt: Gt) {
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
function ReviewLines({
  lanes,
  now,
}: {
  lanes: readonly {
    key: string;
    pr: ThreadPullRequestLink | null;
    phase: ReviewPhase | null;
    status: readonly ReviewStatusPart[] | null;
  }[];
  now: number;
}) {
  const gt = useGT();
  return (
    <>
      {lanes.slice(0, 2).map((l) => (
        <div key={l.key} className="flex gap-1 pl-4 text-xs text-muted-foreground">
          <span
            className={`line-clamp-2 min-w-0 flex-1 ${l.status && reviewStatusStale(l.status, now) ? "text-warning" : ""}`}
          >
            #{l.pr?.number} ·{" "}
            {l.status
              ? reviewStatusLabel(l.status, gt, now)
              : l.phase
                ? reviewLabel(l.phase, gt)
                : ""}
          </span>
          {!statusTimed(l.status) && l.phase?.kind === "waiting" ? (
            <WaitAge since={l.phase.waitingSince} now={now} compact />
          ) : null}
        </div>
      ))}
      {lanes.length > 2 ? (
        <div className="pl-4 text-xs text-muted-foreground">{gt`+${{ count: lanes.length - 2 }} more`}</div>
      ) : null}
    </>
  );
}
function IdleHint({ workstream }: { workstream: Workstream }) {
  const gt = useGT();
  const count = workstream.lanes
    .filter((l) => l.move === "parked")
    .flatMap((l) => l.threads)
    .filter((t) => !t.scheduled && !t.settledAt).length;
  return count ? (
    <div className="pl-4 text-xs text-muted-foreground">{gt`${plural({ count }, { one: part`+${{ count }} idle thread`, other: part`+${{ count }} idle threads` })}`}</div>
  ) : null;
}
export function WorkstreamAvailability() {
  const { status } = useWorkstreams();
  const ids = useConnectedEnvironmentIds();
  const operable = useEnvironmentsWithScope(
    ids.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  if (!status) return null;
  if (!ids.length || !operable.size)
    return (
      <p className="p-3 text-xs text-muted-foreground">
        {ids.length ? (
          <T>This device can view workstreams but not sort them.</T>
        ) : (
          <T>Sorting paused: no connected machine is available to sort workstreams.</T>
        )}
      </p>
    );
  return <OrganizerSettings compact />;
}
export function CreateWorkstream() {
  const [creating, setCreating] = useState(false);
  const data = useWorkstreams();
  const go = useWorkstreamNavigation();
  const canWrite = useWorkstreamWriteAccess();
  return (
    <div className="space-y-2 px-2 py-2">
      {!data.workstreams.length ? (
        <p className="text-xs text-muted-foreground">
          <T>
            Group the login bug, tests and PR under “Fix sign-in” to see what needs your decision.
          </T>
        </p>
      ) : null}
      <Button size="sm" variant="outline" disabled={!canWrite} onClick={() => setCreating(true)}>
        <T>Create workstream</T>
      </Button>
      {creating ? (
        <OrganizeDialog
          creating
          threads={manualCandidates(data.threads)}
          moved={(name) => void go(name)}
          close={() => setCreating(false)}
        />
      ) : null}
    </div>
  );
}
export function WorkstreamSwitch() {
  const { enabled, needsYouCount: needs } = useWorkstreams();
  const view = useUiStateStore((s) => s.sidebarView);
  if (!enabled) return null;
  return (
    <>
      <WorkstreamEngine />
      <WorkstreamGatherDialog />
      <PendingDraftTags />
      <div className="mx-2 mb-1 flex shrink-0 gap-1 rounded-lg bg-secondary p-0.5" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={view === "threads"}
          className="flex-1 rounded-md px-2 py-1 text-xs font-medium aria-selected:bg-sidebar-row-active"
          onClick={() => setSidebarView("threads")}
        >
          <T>Threads</T>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === "workstreams"}
          className="flex-1 rounded-md px-2 py-1 text-xs font-medium aria-selected:bg-sidebar-row-active"
          onClick={() => setSidebarView("workstreams")}
        >
          <T>Workstreams</T>{" "}
          {needs ? (
            <span className="rounded-full bg-warning/20 px-1 text-warning">{needs}</span>
          ) : null}
        </button>
      </div>
    </>
  );
}
export function WorkstreamSidebar({ onNewThread }: { onNewThread: () => void }) {
  const data = useWorkstreams();
  const canWrite = useWorkstreamWriteAccess();
  const pathname = useLocation({ select: (l) => l.pathname });
  const onGoals = pathname === "/workstreams" || pathname === "/workstreams/";
  const [query, setQuery] = useState("");
  const gt = useGT();
  const { setOpenMobile } = useSidebarMobile();
  const close = () => setOpenMobile(false);
  const filtered = data.workstreams.filter((w) =>
    `${w.name} ${w.threads.map((t) => t.title).join(" ")} ${w.prs.map((p) => `#${p.number} ${p.snapshot?.title ?? ""}`).join(" ")}`
      .toLowerCase()
      .includes(query.toLowerCase()),
  );
  const sections = [
    ["working", gt`Working`],
    ["review", gt`In review`],
    ["inactive", gt`Not active`],
    ["settled", gt`Settled`],
  ] as const;
  const oldestWait = (lanes: Workstream["inReview"]) =>
    Math.min(
      ...lanes.map((l) =>
        l.phase?.kind === "waiting" && l.phase.waitingSince
          ? Date.parse(l.phase.waitingSince)
          : Number.POSITIVE_INFINITY,
      ),
    );
  const rowsFor = (key: (typeof sections)[number][0]) =>
    key === "review"
      ? filtered
          .filter((w) => w.section === key)
          .toSorted((a, b) => oldestWait(a.inReview) - oldestWait(b.inReview))
      : filtered.filter((w) => w.section === key);

  return (
    <SidebarContent
      fixedHeader={
        <div className="flex items-center gap-1 p-2">
          <Input
            type="search"
            aria-label={gt`Search workstreams`}
            placeholder={gt`Search workstreams`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`New thread`}
            disabled={!canWrite}
            onClick={onNewThread}
          >
            <SquarePenIcon />
          </Button>
        </div>
      }
    >
      <SidebarGroup>
        {onGoals ? null : <CreateWorkstream />}
        {!onGoals && !pathname.startsWith("/workstreams/") ? <WorkstreamAvailability /> : null}
        <Link
          to="/workstreams"
          onClick={close}
          className="flex items-center gap-2 rounded-md px-2 py-2 text-sm hover:bg-sidebar-row-hover"
        >
          <span className="flex-1">
            <T>Goals</T>
          </span>
          {data.needsYouCount ? (
            <span className="rounded-full bg-warning/20 px-1 text-xs text-warning">
              {data.needsYouCount}
            </span>
          ) : null}
        </Link>
        {sections.map(([key, label]) => (
          <details key={key} open={key !== "settled"}>
            <summary className="cursor-pointer py-2 text-xs text-muted-foreground">
              {label} · {rowsFor(key).length}
            </summary>
            {rowsFor(key).map((w) => {
              const top =
                w.lanes.find((l) => l.move === "you") ??
                w.lanes.find((l) => l.move === "agents") ??
                w.lanes[0];
              return (
                <Link
                  key={w.name}
                  to="/workstreams/$workstream"
                  params={{ workstream: w.name }}
                  onClick={close}
                  className="block rounded-md px-2 py-2 hover:bg-sidebar-row-hover data-[active=true]:bg-sidebar-row-active"
                  activeProps={{ className: "bg-sidebar-row-active" }}
                  data-active={
                    w.threads
                      .concat(w.automation)
                      .some((t) =>
                        isThreadRoutePathname(
                          pathname,
                          scopeThreadRef(t.environmentId, t.threadId),
                        ),
                      ) || undefined
                  }
                >
                  <div className="flex items-center gap-2 text-sm">
                    <StateDot
                      tone={
                        key === "review"
                          ? "review"
                          : top?.move === "you"
                            ? top.tone === "blocked"
                              ? "blocked"
                              : "you"
                            : top?.move === "agents" && w.tone !== "blocked"
                              ? "moving"
                              : w.tone
                      }
                    />
                    <span className="flex-1 truncate">{w.name}</span>
                    {key === "working" && w.inReview.length ? (
                      <span className="rounded-md bg-info/10 px-1 text-3xs text-info">
                        {gt`${{ count: w.inReview.length }} in review`}
                      </span>
                    ) : null}
                    <span className="text-xs text-muted-foreground">
                      <RelativeAge time={w.updatedAt} />
                    </span>
                  </div>
                  {key === "review" ? (
                    <>
                      <ReviewLines lanes={w.inReview} now={data.now} />
                      <IdleHint workstream={w} />
                    </>
                  ) : (
                    <div className="truncate pl-4 text-xs text-muted-foreground">
                      {top ? nextStepLabel(top, gt, data.now, true) : gt`Nothing waiting on you`}
                    </div>
                  )}
                </Link>
              );
            })}
            {key === "settled" ? (
              <p className="p-2 text-xs text-muted-foreground">
                <T>Older settled threads are in Threads → Settled.</T>
              </p>
            ) : null}
          </details>
        ))}
        <Link
          to="/workstreams/ungrouped"
          onClick={close}
          className="mt-2 rounded-md px-2 py-2 text-sm hover:bg-sidebar-row-hover"
        >
          <span className="flex flex-wrap items-center gap-2">
            <span>
              <T>Ungrouped threads</T> · {data.ungrouped.length}
            </span>
            {data.ungroupedInReview.length ? (
              <span className="rounded-md bg-info/10 px-1 text-3xs text-info">{gt`${{ count: data.ungroupedInReview.length }} in review`}</span>
            ) : null}
          </span>
          <p className="text-xs text-muted-foreground">{gt`${{ work: data.ungrouped.filter((t) => !t.personal).length }} work · ${{ personal: data.ungrouped.filter((t) => t.personal).length }} personal chats`}</p>
        </Link>
      </SidebarGroup>
    </SidebarContent>
  );
}
export function useWorkstreamNavigation() {
  const navigate = useNavigate();
  return (name?: string) => {
    setSidebarView("workstreams");
    return name
      ? navigate({ to: "/workstreams/$workstream", params: { workstream: name } })
      : navigate({ to: "/workstreams" });
  };
}
