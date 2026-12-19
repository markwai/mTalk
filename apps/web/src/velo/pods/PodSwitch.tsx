import { T, useGT } from "gt-react";
import { Loader2Icon, LayersIcon } from "lucide-react";

import { useClientSettings } from "../../hooks/useSettings";
import { persistState, type SidebarViewMode, useUiStateStore } from "../../uiStateStore";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { toastManager } from "../../components/ui/toast";
import { usePodsStore } from "./state";

export function setSidebarView(sidebarView: SidebarViewMode) {
  useUiStateStore.setState({ sidebarView });
  persistState(useUiStateStore.getState());
}

export function toggleCollapsedAreaId(areaId: string) {
  const current = useUiStateStore.getState().collapsedAreaIds;
  const next = current.includes(areaId)
    ? current.filter((id) => id !== areaId)
    : [...current, areaId];
  useUiStateStore.setState({ collapsedAreaIds: next });
  persistState(useUiStateStore.getState());
}

export function PodSwitch() {
  const gt = useGT();
  const enabled = useClientSettings((s) => s.workstreamsEnabled);
  const view = useUiStateStore((s) => s.sidebarView);
  const organizing = usePodsStore((s) => s.organizing);
  const organizerId = usePodsStore((s) => s.organizerId);
  const runOrganizeNow = usePodsStore((s) => s.runOrganizeNow);

  if (!enabled) return null;

  const handleOrganizeNow = async () => {
    if (!runOrganizeNow || organizing) return;
    const feedback = await runOrganizeNow(true);
    if (!feedback) return;
    if (feedback.error) {
      toastManager.add({ type: "error", title: gt`Could not auto-group Pods` });
    } else if (feedback.placedCount > 0) {
      toastManager.add({
        type: "success",
        title: gt`Grouped ${{ count: feedback.placedCount }} threads into Pods`,
      });
    } else if (feedback.ran && feedback.areasCount > 0) {
      toastManager.add({
        type: "success",
        title: gt`Organized into ${{ count: feedback.areasCount }} Areas`,
      });
    } else {
      toastManager.add({
        type: "info",
        title: gt`No new Pod groupings found`,
      });
    }
  };

  return (
    <div className="mx-2 mb-1 flex shrink-0 items-center gap-1">
      <div
        className="flex min-w-0 flex-1 gap-0.5 rounded-lg bg-secondary p-0.5"
        role="tablist"
        aria-label={gt`Sidebar zoom level`}
      >
        <button
          type="button"
          role="tab"
          aria-selected={view === "areas"}
          className="flex-1 cursor-pointer rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground transition-colors aria-selected:bg-sidebar-row-active aria-selected:text-sidebar-foreground"
          onClick={() => setSidebarView("areas")}
        >
          <T>Areas</T>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === "pods"}
          className="flex-1 cursor-pointer rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground transition-colors aria-selected:bg-sidebar-row-active aria-selected:text-sidebar-foreground"
          onClick={() => setSidebarView("pods")}
        >
          <T>Pods</T>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === "threads"}
          className="flex-1 cursor-pointer rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground transition-colors aria-selected:bg-sidebar-row-active aria-selected:text-sidebar-foreground"
          onClick={() => setSidebarView("threads")}
        >
          <T>Threads</T>
        </button>
      </div>
      {(view === "pods" || view === "areas") && organizerId ? (
        <SharedTooltipTrigger
          label={organizing ? gt`Auto-grouping Pods…` : gt`Auto-group Pods & Areas now`}
          render={
            <button
              type="button"
              disabled={organizing}
              onClick={() => void handleOrganizeNow()}
              aria-label={gt`Auto-group Pods & Areas now`}
              className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground disabled:opacity-50"
            />
          }
        >
          {organizing ? (
            <Loader2Icon className="size-3.5 animate-spin" />
          ) : (
            <LayersIcon className="size-3.5" />
          )}
        </SharedTooltipTrigger>
      ) : null}
    </div>
  );
}
