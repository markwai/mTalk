import { T, useGT } from "gt-react";
import { Loader2Icon, SparklesIcon } from "lucide-react";

import { useClientSettings } from "../../hooks/useSettings";
import { persistState, useUiStateStore } from "../../uiStateStore";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { toastManager } from "../../components/ui/toast";
import { PodAutoEngine } from "./PodAutoEngine";
import { usePodsStore } from "./state";

export function setSidebarView(sidebarView: "threads" | "pods") {
  useUiStateStore.setState({ sidebarView });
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
    } else {
      toastManager.add({
        type: "info",
        title: gt`No new Pod groupings found`,
      });
    }
  };

  return (
    <>
      <PodAutoEngine />
      <div className="mx-2 mb-1 flex shrink-0 items-center gap-1">
        <div
          className="flex min-w-0 flex-1 gap-1 rounded-lg bg-secondary p-0.5"
          role="tablist"
          aria-label={gt`Sidebar view`}
        >
          <button
            type="button"
            role="tab"
            aria-selected={view === "threads"}
            className="flex-1 cursor-pointer rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors aria-selected:bg-sidebar-row-active aria-selected:text-sidebar-foreground"
            onClick={() => setSidebarView("threads")}
          >
            <T>Threads</T>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "pods"}
            className="flex-1 cursor-pointer rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors aria-selected:bg-sidebar-row-active aria-selected:text-sidebar-foreground"
            onClick={() => setSidebarView("pods")}
          >
            <T>Pods</T>
          </button>
        </div>
        {view === "pods" && organizerId ? (
          <SharedTooltipTrigger
            label={organizing ? gt`Auto-grouping Pods…` : gt`Auto-group Pods now`}
            render={
              <button
                type="button"
                disabled={organizing}
                onClick={() => void handleOrganizeNow()}
                aria-label={gt`Auto-group Pods now`}
                className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground disabled:opacity-50"
              />
            }
          >
            {organizing ? (
              <Loader2Icon className="size-3.5 animate-spin" />
            ) : (
              <SparklesIcon className="size-3.5" />
            )}
          </SharedTooltipTrigger>
        ) : null}
      </div>
    </>
  );
}
