import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { findPodOrchestrator } from "@t3tools/shared/velo/pods";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { LayersIcon } from "lucide-react";

import type {
  CommandPaletteActionItem,
  CommandPaletteGroup,
} from "../../components/CommandPalette.logic";
import { ThreadGroupIcon } from "../../components/ProjectFavicon";
import { toastManager } from "../../components/ui/toast";
import { useClientSettings } from "../../hooks/useSettings";
import { environmentThreadShells } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import { setSidebarView } from "./PodSwitch";
import { usePodsStore } from "./state";

export function usePodPaletteGroups(query: string): ReadonlyArray<CommandPaletteGroup> {
  const gt = useGT();
  const navigate = useNavigate();
  const enabled = useClientSettings((s) => s.workstreamsEnabled);
  const threads = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const organizerId = usePodsStore((s) => s.organizerId);
  const runOrganizeNow = usePodsStore((s) => s.runOrganizeNow);
  const areas = usePodsStore((s) => s.areas);

  if (!enabled) return [];

  const q = query.trim().toLowerCase();
  const seen = new Map<string, NonNullable<(typeof threads)[number]["group"]>>();
  for (const thread of threads) {
    if (thread.archivedAt !== null || !thread.group) continue;
    if (!seen.has(thread.group.id)) seen.set(thread.group.id, thread.group);
  }

  const items: CommandPaletteActionItem[] = [];

  if (!q || "areas".includes(q) || "zoom".includes(q) || "pods".includes(q)) {
    items.push({
      value: "pods:zoom-areas",
      kind: "action",
      title: gt`Switch sidebar to Areas (macro zoom)`,
      searchTerms: ["areas", "zoom", "pods", "macro", "sidebar"],
      icon: <LayersIcon className="size-4" />,
      run: async () => {
        setSidebarView("areas");
      },
    });
  }

  for (const area of areas) {
    if (q && !area.name.toLowerCase().includes(q) && !"areas".includes(q)) continue;
    items.push({
      value: `area:${area.id}`,
      kind: "action",
      title: area.name,
      description: gt`Open Area overview`,
      searchTerms: ["area", "zoom", "pods", area.name],
      icon: area.icon ? (
        <ThreadGroupIcon icon={area.icon} className="size-4" />
      ) : (
        <LayersIcon className="size-4" />
      ),
      run: async () => {
        setSidebarView("areas");
        await navigate({ to: "/area/$areaId", params: { areaId: area.id } });
      },
    });
  }

  if (organizerId && runOrganizeNow) {
    const label = gt`Auto-group Pods now`;
    if (!q || label.toLowerCase().includes(q) || "pods".includes(q)) {
      items.push({
        value: "pods:auto-group-now",
        kind: "action",
        title: label,
        searchTerms: ["pods", "group", "organize", "auto-group"],
        icon: <LayersIcon className="size-4" />,
        run: async () => {
          setSidebarView("pods");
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
            toastManager.add({ type: "info", title: gt`No new Pod groupings found` });
          }
        },
      });
    }
  }

  for (const group of seen.values()) {
    if (q && !group.name.toLowerCase().includes(q) && !"pods".includes(q)) continue;
    const orchestrator = findPodOrchestrator(threads, group.id);
    items.push({
      value: `pod:${group.id}`,
      kind: "action",
      title: group.name,
      description: gt`Open Pod orchestrator`,
      searchTerms: ["pod", "group", "orchestrator", group.name],
      icon: group.icon ? (
        <ThreadGroupIcon icon={group.icon} className="size-4" />
      ) : (
        <LayersIcon className="size-4" />
      ),
      run: async () => {
        setSidebarView("pods");
        if (orchestrator) {
          await navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(
              scopeThreadRef(orchestrator.environmentId, orchestrator.id),
            ),
          });
        } else {
          await navigate({ to: "/pod/$groupId", params: { groupId: group.id } });
        }
      },
    });
  }

  if (items.length === 0) return [];
  return [
    {
      value: "pods",
      label: gt`Pods`,
      items,
    },
  ];
}
