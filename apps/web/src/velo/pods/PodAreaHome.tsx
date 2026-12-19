import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { buildPodAreaViews } from "@t3tools/client-runtime/velo/podAreas";
import {
  buildPodBrief,
  buildPodThreadBrief,
  computePodGravityLayout,
  POD_GRAVITY_STAGE,
  podMemberKey,
  type PodGravityNode,
} from "@t3tools/client-runtime/velo/podGravity";
import { collectPodOrchestrators } from "@t3tools/client-runtime/velo/pods";
import { filterThreadsForPodsView } from "@t3tools/shared/velo/pods";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, CheckIcon, LayersIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { ThreadGroupIcon } from "../../components/ProjectFavicon";
import { Button } from "../../components/ui/button";
import { SidebarInset } from "../../components/ui/sidebar";
import { toastManager } from "../../components/ui/toast";
import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironments } from "../../state/environments";
import { environmentSummaries } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useUiStateStore } from "../../uiStateStore";
import { formatShortAge, PodMemberInlineApprovals, shortHostLabel } from "./PodGravityWellHome";
import { PodNotificationCountBadge } from "./PodNotificationBadge";
import { usePodsStore } from "./state";
import { usePodMemberDigests } from "./usePodMemberDigests";

const EMPTY_VISITED_BY_KEY: Readonly<Record<string, string>> = {};

export function PodAreaHome({ areaId }: { readonly areaId: string }) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();

  const areas = usePodsStore((s) => s.areas);
  const sortOrder = useClientSettings((s) => s.podSortOrder);
  const threads = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const connectedIds = useAtomValue(environmentSummaries.connectedEnvironmentIdsAtom);
  const { environments } = useEnvironments();
  const envLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const visitThread = useOrchestrationCommand(threadEnvironment.visit, { reportFailure: false });

  const [selectedState, setSelectedState] = useState<{
    readonly areaId: string;
    readonly key: string | null;
  }>({ areaId, key: null });
  const [visitedState, setVisitedState] = useState<{
    readonly areaId: string;
    readonly byKey: Readonly<Record<string, string>>;
  }>({ areaId, byKey: EMPTY_VISITED_BY_KEY });

  const [now, setNow] = useState(() => new Date().toISOString());
  const nextWakeAtMs = threads.reduce<number | null>((earliest, thread) => {
    if (!thread.snoozedUntil) return earliest;
    const ms = Date.parse(thread.snoozedUntil);
    if (!Number.isFinite(ms) || ms <= Date.parse(now)) return earliest;
    return earliest === null || ms < earliest ? ms : earliest;
  }, null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- wakes snoozed Area threads at their next snooze expiry without polling
  useEffect(() => {
    if (nextWakeAtMs === null) return;
    const delay = Math.max(250, Math.min(2_147_483_647, nextWakeAtMs - Date.now() + 50));
    const timer = window.setTimeout(() => setNow(new Date().toISOString()), delay);
    return () => window.clearTimeout(timer);
  }, [nextWakeAtMs]);

  const optimisticVisitedByKey =
    visitedState.areaId === areaId ? visitedState.byKey : EMPTY_VISITED_BY_KEY;

  const activeThreads = filterThreadsForPodsView(threads, true)
    .filter(
      (t) =>
        t.archivedAt === null &&
        t.settledOverride !== "settled" &&
        !effectiveSnoozed(t, { now }) &&
        t.lineage.relationshipToParent !== "subagent" &&
        !t.lineage.sideChat &&
        t.delegatedFrom == null &&
        t.workflowRun == null,
    )
    .map((thread) => {
      const optimistic = optimisticVisitedByKey[podMemberKey(thread)];
      if (!optimistic || (thread.lastVisitedAt != null && thread.lastVisitedAt >= optimistic)) {
        return thread;
      }
      return { ...thread, lastVisitedAt: optimistic };
    });

  const orchestratorsByGroupId = collectPodOrchestrators(threads);
  const areaViews = buildPodAreaViews({
    areas,
    threads: activeThreads,
    orchestratorsByGroupId,
    projects,
    sortOrder,
    otherLabel: gt`Other`,
  });
  const area = areaViews.find((view) => view.id === areaId) ?? null;
  const members = area ? area.allThreads : [];
  const digestsByKey = usePodMemberDigests(members, connectedIds);

  if (!area) {
    return (
      <SidebarInset className="h-dvh min-h-0 flex-1 flex-col">
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <p className="text-sm font-medium text-foreground">
            <T>Area not found</T>
          </p>
          <p className="max-w-sm text-xs text-muted-foreground">
            <T>This Area has no active threads right now.</T>
          </p>
          <Button variant="outline" size="sm" onClick={() => void navigate({ to: "/" })}>
            <T>Back to threads</T>
          </Button>
        </div>
      </SidebarInset>
    );
  }

  const layout = computePodGravityLayout(members);
  const brief = buildPodBrief({
    groupName: area.name,
    layout,
    digestsByKey,
    resolve: messages,
  });
  const rawSelectedKey = selectedState.areaId === areaId ? selectedState.key : null;
  const selectedNode: PodGravityNode | null = rawSelectedKey
    ? (layout.nodes.find((n) => n.key === rawSelectedKey) ?? null)
    : null;
  const selectedKey = selectedNode?.key ?? null;

  const openThread = (thread: EnvironmentThreadShell) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
    });
  };

  const openPod = (groupId: string, orchestrator: EnvironmentThreadShell | null) => {
    if (orchestrator) {
      openThread(orchestrator);
    } else {
      void navigate({ to: "/pod/$groupId", params: { groupId } });
    }
  };

  const markRead = (thread: EnvironmentThreadShell) => {
    const visitedAt = new Date().toISOString();
    const memberKey = podMemberKey(thread);
    void visitThread({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, visitedAt },
    }).then((result) => {
      if (result._tag !== "Success") {
        toastManager.add({ type: "error", title: gt`Could not mark thread read` });
        return;
      }
      useUiStateStore.getState().markThreadVisited(memberKey, visitedAt);
      setVisitedState((prev) => ({
        areaId,
        byKey: {
          ...(prev.areaId === areaId ? prev.byKey : EMPTY_VISITED_BY_KEY),
          [memberKey]: visitedAt,
        },
      }));
      setSelectedState((prev) =>
        prev.areaId === areaId && prev.key === memberKey ? { areaId, key: null } : prev,
      );
    });
  };

  const { width: W, height: H, cx: CX, cy: CY, aspect: ASPECT, radii } = POD_GRAVITY_STAGE;
  const nearCount = layout.counts.near;

  return (
    <SidebarInset className="h-dvh min-h-0 flex-1 flex-col">
      <div className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-4">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-3">
          {/* Header + child Pod quick-jump chips */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {area.icon ? (
                <ThreadGroupIcon icon={area.icon} className="size-4 shrink-0" />
              ) : (
                <LayersIcon className="size-4 shrink-0 text-muted-foreground" />
              )}
              <h1 className="text-sm font-semibold text-foreground">{area.name}</h1>
              <span className="font-mono text-2xs text-muted-foreground">
                {gt`${{ count: area.totalThreadCount }} active`}
              </span>
              {area.attentionCount > 0 ? (
                <PodNotificationCountBadge count={area.attentionCount} />
              ) : null}
            </div>
          </div>

          {area.pods.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {area.pods.map((pod) => (
                <button
                  key={pod.group.id}
                  type="button"
                  onClick={() => openPod(pod.group.id, pod.orchestrator)}
                  className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-1 text-2xs font-medium text-foreground transition-colors hover:border-primary/60 ${
                    pod.allWorking ? "opacity-65" : ""
                  }`}
                >
                  {pod.group.icon ? (
                    <ThreadGroupIcon icon={pod.group.icon} className="size-3 shrink-0" />
                  ) : (
                    <LayersIcon className="size-3 shrink-0 text-muted-foreground" />
                  )}
                  <span className="max-w-[180px] truncate">{pod.group.name}</span>
                  <span className="font-mono text-3xs text-muted-foreground">
                    {pod.members.length}
                  </span>
                  {pod.attentionCount > 0 ? (
                    <PodNotificationCountBadge count={pod.attentionCount} />
                  ) : null}
                </button>
              ))}
            </div>
          ) : null}

          {/* Pinned Area Brief */}
          <div
            className="flex flex-col gap-2 rounded-2xl border border-border bg-card px-4 py-3 shadow-xs"
            onClick={() => {
              if (selectedKey) setSelectedState({ areaId, key: null });
            }}
          >
            <div className="flex items-center gap-2">
              <span className="font-mono text-3xs font-semibold tracking-wider text-muted-foreground uppercase">
                <T>Area Brief</T>
              </span>
              {layout.counts.near > 0 ? (
                <PodNotificationCountBadge count={layout.counts.near} />
              ) : null}
            </div>
            <p className="text-xs leading-relaxed text-foreground">{brief.summary}</p>
            {brief.latestItems.length > 0 ? (
              <div className="flex flex-col gap-1 border-t border-border/60 pt-2">
                <span className="font-mono text-3xs font-semibold tracking-wider text-muted-foreground uppercase">
                  <T>What&apos;s Latest</T>
                </span>
                {brief.latestItems.map((item) => (
                  <p key={item.key} className="truncate text-2xs text-muted-foreground">
                    <span className="font-medium text-foreground">{item.shortTitle}: </span>
                    {item.snippet}
                  </p>
                ))}
              </div>
            ) : null}
            {brief.nextItems.length > 0 ? (
              <div className="flex flex-col gap-1 border-t border-border/60 pt-2">
                <span className="font-mono text-3xs font-semibold tracking-wider text-muted-foreground uppercase">
                  <T>What&apos;s Next</T>
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {brief.nextItems.slice(0, 4).map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        if (item.spokeNumber !== null) {
                          setSelectedState({ areaId, key: item.key });
                        } else {
                          openThread(item.thread);
                        }
                      }}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 py-1 text-2xs text-foreground transition-colors hover:border-primary/60"
                    >
                      <span className="max-w-[160px] truncate font-medium">{item.shortTitle}</span>
                      <span className="text-muted-foreground">· {item.summary}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>

          {/* Gravity Well Radar across all threads in the Area */}
          <div
            data-area-gravity-stage="true"
            onClick={() => {
              if (selectedKey) setSelectedState({ areaId, key: null });
            }}
            className="relative w-full overflow-hidden rounded-2xl border border-border bg-card shadow-xs"
            style={{ height: H }}
          >
            <svg
              aria-hidden
              viewBox={`0 0 ${W} ${H}`}
              preserveAspectRatio="none"
              className="pointer-events-none absolute inset-0 size-full"
            >
              {(["far", "mid", "near"] as const).map((tier) => {
                const rx = radii[tier];
                const ry = rx * ASPECT;
                return (
                  <ellipse
                    key={tier}
                    cx={CX}
                    cy={CY}
                    rx={rx}
                    ry={ry}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={1}
                    strokeDasharray={tier === "near" ? "none" : "4 5"}
                    className={tier === "near" ? "text-destructive/25" : "text-muted-foreground/20"}
                  />
                );
              })}
              {layout.nodes.map((node) => {
                const active = selectedKey === node.key;
                return (
                  <line
                    key={`spoke-${node.key}`}
                    x1={CX}
                    y1={CY}
                    x2={node.x}
                    y2={node.y}
                    stroke={active ? node.color : "currentColor"}
                    strokeWidth={active ? 2 : 1}
                    strokeOpacity={active ? 0.85 : selectedKey ? 0.14 : 0.28}
                    className="text-muted-foreground"
                  />
                );
              })}
            </svg>

            {layout.nodes.map((node) => {
              const isSelected = selectedKey === node.key;
              const dimmed = Boolean(selectedKey && !isSelected);
              const host = shortHostLabel(envLabelById.get(node.thread.environmentId));
              const nodeBrief = buildPodThreadBrief({
                thread: node.thread,
                digest: digestsByKey.get(node.key),
                resolve: messages,
              });

              return (
                <div
                  key={node.key}
                  className={`absolute z-[2] -translate-x-1/2 -translate-y-1/2 transition-all hover:z-10 focus-within:z-10 ${
                    dimmed ? "opacity-35 hover:opacity-90" : ""
                  } ${isSelected ? "z-10" : ""}`}
                  style={{ left: `${node.xPct}%`, top: `${node.yPct}%` }}
                >
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      setSelectedState({ areaId, key: isSelected ? null : node.key });
                    }}
                    className={`relative flex max-w-[184px] cursor-pointer items-center gap-1.5 rounded-full border bg-card px-2.5 py-1.5 shadow-sm transition-all hover:-translate-y-0.5 hover:border-primary/70 ${
                      isSelected
                        ? "border-primary ring-2 ring-primary/20"
                        : node.tier === "near"
                          ? "border-destructive/55"
                          : "border-border"
                    }`}
                  >
                    {node.tier === "near" ? (
                      <PodNotificationCountBadge count={1} className="absolute -top-2 -right-1.5" />
                    ) : null}
                    <span
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: node.color }}
                    />
                    <span className="truncate text-2xs font-semibold text-foreground">
                      {nearCount === 1 && node.tier === "near"
                        ? node.thread.title
                        : node.shortTitle}
                    </span>
                    {host ? (
                      <span className="shrink-0 font-mono text-3xs text-muted-foreground">
                        {host}
                      </span>
                    ) : null}
                    <span className="sr-only">{nodeBrief.statusLabel}</span>
                  </button>
                </div>
              );
            })}

            {selectedNode
              ? (() => {
                  const nodeBrief = buildPodThreadBrief({
                    thread: selectedNode.thread,
                    digest: digestsByKey.get(selectedNode.key),
                    resolve: messages,
                  });
                  const host = shortHostLabel(envLabelById.get(selectedNode.thread.environmentId));
                  const top =
                    selectedNode.tier === "near"
                      ? undefined
                      : selectedNode.tier === "mid"
                        ? Math.max(16, Math.min(82, Math.round(selectedNode.y - 84)))
                        : Math.min(118, Math.round(selectedNode.y + 32));
                  const maxHeight = top === undefined ? H - 28 : Math.max(180, H - top - 12);
                  const cardW = 340;
                  const clampedX = Math.max(
                    cardW / 2 + 12,
                    Math.min(W - cardW / 2 - 12, selectedNode.x),
                  );

                  return (
                    <div
                      className="absolute z-20 -translate-x-1/2 select-text"
                      style={{
                        left: `${(clampedX / W) * 100}%`,
                        ...(top === undefined ? { bottom: 12 } : { top }),
                      }}
                      onClick={(event) => event.stopPropagation()}
                    >
                      <div
                        className="relative w-[340px] max-w-[calc(100vw-3rem)] rounded-2xl border-2 border-primary bg-card shadow-lg ring-2 ring-primary/20"
                        style={{ borderLeftWidth: 3.5, borderLeftColor: selectedNode.color }}
                      >
                        <div
                          className="flex flex-col gap-2 overflow-y-auto p-3"
                          style={{ maxHeight }}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-xs font-semibold text-foreground">
                              {selectedNode.thread.title}
                            </span>
                            <button
                              type="button"
                              aria-label={gt`Close thread brief`}
                              onClick={() => setSelectedState({ areaId, key: null })}
                              className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border bg-background text-muted-foreground hover:text-foreground"
                            >
                              <XIcon className="size-3" />
                            </button>
                          </div>
                          <div className="flex items-center gap-1.5 text-3xs text-muted-foreground">
                            {host ? (
                              <span className="rounded border border-border bg-secondary px-1 py-px font-mono font-semibold text-foreground">
                                {host}
                              </span>
                            ) : null}
                            <span>{nodeBrief.statusLabel}</span>
                            <span>· {formatShortAge(nodeBrief.updatedAt, gt`now`)}</span>
                          </div>
                          <div className="rounded-lg border border-border/70 bg-background px-2 py-1.5 text-xs leading-snug">
                            <span className="mr-1.5 font-mono text-3xs font-semibold text-muted-foreground uppercase">
                              <T>Latest</T>
                            </span>
                            <span className="text-foreground">{nodeBrief.latest}</span>
                          </div>
                          {selectedNode.thread.hasPendingApprovals ? (
                            <PodMemberInlineApprovals
                              threadRef={scopeThreadRef(
                                selectedNode.thread.environmentId,
                                selectedNode.thread.id,
                              )}
                            />
                          ) : null}
                          <div className="flex items-center justify-between gap-2 pt-1">
                            <div className="flex items-center gap-1.5">
                              {selectedNode.tier === "near" &&
                              !selectedNode.thread.hasPendingApprovals &&
                              !selectedNode.thread.hasPendingUserInput ? (
                                <button
                                  type="button"
                                  onClick={() => markRead(selectedNode.thread)}
                                  className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-2xs font-medium text-foreground hover:bg-secondary"
                                >
                                  <CheckIcon className="size-3" />
                                  <T>Mark read</T>
                                </button>
                              ) : null}
                              {selectedNode.thread.group ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    openPod(
                                      selectedNode.thread.group!.id,
                                      orchestratorsByGroupId.get(selectedNode.thread.group!.id) ??
                                        null,
                                    )
                                  }
                                  className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-primary/40 bg-primary/10 px-2 py-1 text-2xs font-semibold text-foreground hover:bg-primary/20"
                                >
                                  <T>Open Pod</T>
                                </button>
                              ) : null}
                            </div>
                            <button
                              type="button"
                              onClick={() => openThread(selectedNode.thread)}
                              className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-2xs font-medium text-muted-foreground hover:text-foreground"
                            >
                              <T>Open</T>
                              <ArrowUpRightIcon className="size-3" />
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })()
              : null}
          </div>

          {layout.overflowMembers.length > 0 ? (
            <div className="flex flex-col gap-1.5 rounded-2xl border border-border bg-card px-4 py-3">
              <span className="font-mono text-3xs font-semibold tracking-wider text-muted-foreground uppercase">
                {gt`More threads (${{ count: layout.overflowMembers.length }})`}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {layout.overflowMembers.map((member) => (
                  <button
                    key={podMemberKey(member)}
                    type="button"
                    onClick={() => openThread(member)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-border bg-background px-2.5 py-1 text-2xs text-foreground hover:border-primary/60"
                  >
                    <span className="max-w-[200px] truncate">{member.title}</span>
                    <ArrowUpRightIcon className="size-3 text-muted-foreground" />
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </SidebarInset>
  );
}
