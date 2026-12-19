import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { buildPodAreaViews } from "@t3tools/client-runtime/velo/podAreas";
import { isPodThreadAttention, isPodThreadWorking } from "@t3tools/client-runtime/velo/pods";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, LayersIcon } from "lucide-react";

import { ThreadGroupIcon } from "../../components/ProjectFavicon";
import { useClientSettings } from "../../hooks/useSettings";
import { useUiStateStore } from "../../uiStateStore";
import { PodNotificationCountBadge } from "./PodNotificationBadge";
import { setSidebarView, toggleCollapsedAreaId } from "./PodSwitch";
import { usePodsStore } from "./state";

export function SidebarAreasList({
  activeThreads,
  orchestratorsByGroupId,
  projects,
  snoozedCount,
  settledCount,
  activeAreaId,
  activeRouteThreadKey,
  onOpenArea,
  onOpenPod,
  onOpenThread,
}: {
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly orchestratorsByGroupId: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly projects: readonly EnvironmentProject[];
  readonly snoozedCount: number;
  readonly settledCount: number;
  readonly activeAreaId: string | null;
  readonly activeRouteThreadKey: string | null;
  readonly onOpenArea: (areaId: string) => void;
  readonly onOpenPod: (groupId: string, orchestrator: EnvironmentThreadShell | null) => void;
  readonly onOpenThread: (thread: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  const areas = usePodsStore((s) => s.areas);
  const sortOrder = useClientSettings((s) => s.podSortOrder);
  const collapsedAreaIds = useUiStateStore((s) => s.collapsedAreaIds);
  const collapsedSet = new Set(collapsedAreaIds);

  const areaViews = buildPodAreaViews({
    areas,
    threads: activeThreads,
    orchestratorsByGroupId,
    projects,
    sortOrder,
    otherLabel: gt`Other`,
  });

  if (areaViews.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-8 text-center text-xs text-muted-foreground">
        <T>No active Areas right now.</T>
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col gap-1.5 px-1.5 pb-4" data-sidebar-areas="true">
      {areaViews.map((area) => {
        const collapsed = collapsedSet.has(area.id);
        const isAreaActive = activeAreaId === area.id;

        return (
          <section
            key={area.id}
            data-area-id={area.id}
            className={`flex flex-col rounded-lg border border-sidebar-border/60 bg-card/40 ${
              area.allWorking ? "opacity-65" : ""
            }`}
          >
            <div
              className={`flex items-center gap-1 rounded-t-lg px-1.5 py-1.5 transition-colors ${
                collapsed ? "rounded-b-lg" : ""
              } ${
                isAreaActive
                  ? "bg-sidebar-row-active text-sidebar-foreground"
                  : "hover:bg-sidebar-row-hover"
              }`}
            >
              <button
                type="button"
                aria-label={
                  collapsed
                    ? gt`Expand ${{ name: area.name }}`
                    : gt`Collapse ${{ name: area.name }}`
                }
                aria-expanded={!collapsed}
                onClick={() => toggleCollapsedAreaId(area.id)}
                className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
              >
                {collapsed ? (
                  <ChevronRightIcon className="size-3.5" />
                ) : (
                  <ChevronDownIcon className="size-3.5" />
                )}
              </button>

              <button
                type="button"
                onClick={() => onOpenArea(area.id)}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
              >
                {area.icon ? (
                  <ThreadGroupIcon icon={area.icon} className="size-3.5 shrink-0" />
                ) : (
                  <LayersIcon className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                <span className="min-w-0 flex-1 truncate text-xs font-semibold text-sidebar-foreground">
                  {area.name}
                </span>
                <span className="shrink-0 font-mono text-3xs text-muted-foreground">
                  {area.totalThreadCount}
                </span>
                {area.attentionCount > 0 ? (
                  <PodNotificationCountBadge count={area.attentionCount} />
                ) : null}
              </button>
            </div>

            {!collapsed ? (
              <div className="flex flex-col gap-0.5 border-t border-sidebar-border/40 px-1.5 py-1">
                {area.pods.map((pod) => {
                  const orchKey = pod.orchestrator
                    ? scopedThreadKey(
                        scopeThreadRef(pod.orchestrator.environmentId, pod.orchestrator.id),
                      )
                    : null;
                  const isPodActive =
                    (orchKey !== null && activeRouteThreadKey === orchKey) ||
                    pod.members.some(
                      (member) =>
                        scopedThreadKey(scopeThreadRef(member.environmentId, member.id)) ===
                        activeRouteThreadKey,
                    );

                  return (
                    <button
                      key={pod.group.id}
                      type="button"
                      data-area-pod-id={pod.group.id}
                      onClick={() => onOpenPod(pod.group.id, pod.orchestrator)}
                      className={`flex min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-left transition-colors ${
                        isPodActive
                          ? "bg-sidebar-row-active text-sidebar-foreground"
                          : "text-sidebar-foreground/90 hover:bg-sidebar-row-hover"
                      } ${pod.allWorking ? "opacity-65" : ""}`}
                    >
                      {pod.group.icon ? (
                        <ThreadGroupIcon icon={pod.group.icon} className="size-3 shrink-0" />
                      ) : (
                        <LayersIcon className="size-3 shrink-0 text-muted-foreground" />
                      )}
                      <span className="min-w-0 flex-1 truncate text-2xs font-medium">
                        {pod.group.name}
                      </span>
                      <span className="shrink-0 font-mono text-3xs text-muted-foreground">
                        {pod.members.length}
                      </span>
                      {pod.attentionCount > 0 ? (
                        <PodNotificationCountBadge count={pod.attentionCount} />
                      ) : null}
                    </button>
                  );
                })}

                {area.strayThreads.map((thread) => {
                  const threadKey = scopedThreadKey(
                    scopeThreadRef(thread.environmentId, thread.id),
                  );
                  const isActive = activeRouteThreadKey === threadKey;
                  const needsYou = isPodThreadAttention(thread);
                  const working = isPodThreadWorking(thread);

                  return (
                    <button
                      key={threadKey}
                      type="button"
                      onClick={() => onOpenThread(thread)}
                      className={`flex min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-left transition-colors ${
                        isActive
                          ? "bg-sidebar-row-active text-sidebar-foreground"
                          : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                      } ${working && !needsYou ? "opacity-65" : ""}`}
                    >
                      <span
                        aria-hidden
                        className={`size-1.5 shrink-0 rounded-full ${
                          needsYou
                            ? "bg-destructive"
                            : working
                              ? "bg-primary"
                              : "bg-muted-foreground/40"
                        }`}
                      />
                      <span className="min-w-0 flex-1 truncate text-2xs">{thread.title}</span>
                      {needsYou ? <PodNotificationCountBadge count={1} /> : null}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </section>
        );
      })}

      {snoozedCount > 0 || settledCount > 0 ? (
        <button
          type="button"
          onClick={() => setSidebarView("pods")}
          className="mt-1 cursor-pointer rounded-md px-2 py-1 text-left text-3xs text-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
        >
          <T>Switch to Pods for snoozed and settled threads</T>
        </button>
      ) : null}
    </div>
  );
}
