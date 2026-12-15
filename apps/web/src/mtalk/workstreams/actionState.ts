import { dictionary } from "./dictionary";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { validWorkstreamName } from "@t3tools/shared/mtalk/workstreamPlacement";
import type { ScopedThreadRef } from "@t3tools/contracts";
export const useWorkstreamDrafts = create(
  persist<{
    tabs: Record<string, readonly ScopedThreadRef[]>;
    panel: Record<string, string>;
    chat: Record<string, string>;
    chatDrafts: Record<string, import("../../composerDraftStore").DraftId>;
    sendTargets: Record<
      string,
      import("@t3tools/contracts").WorkstreamSendTarget & {
        loadedModel?: import("@t3tools/contracts").ModelSelection;
        loadedRuntimeMode?: import("@t3tools/contracts").RuntimeMode;
      }
    >;
    pendingSends: Record<string, import("./chatState.logic").PendingWorkstreamSend | null>;
    dismissedSends: Record<string, readonly string[]>;
    highlight: { key: string; sendId: string } | null;
    dismissedUpdates: Record<string, readonly string[]>;
    assignments: Record<string, { name: string }>;
    /** How far the goal map is zoomed in: 1 goals, 2 threads, 3 subagents. */
    goalZoom: number;
  }>(
    () => ({
      tabs: Object.create(null),
      panel: Object.create(null),
      chat: Object.create(null),
      chatDrafts: Object.create(null),
      sendTargets: Object.create(null),
      pendingSends: Object.create(null),
      dismissedSends: Object.create(null),
      highlight: null,
      dismissedUpdates: Object.create(null),
      assignments: Object.create(null),
      goalZoom: 2,
    }),
    {
      name: "mtalk:workstream-drafts:v1",
      partialize: (s) => ({ ...s, highlight: null }),
      merge: (saved, current) => {
        const s = saved as Partial<typeof current> | undefined;
        const assignments = dictionary(s?.assignments ?? {});
        for (const [id, assignment] of Object.entries(assignments)) {
          if (typeof assignment?.name !== "string" || !validWorkstreamName(assignment.name))
            delete assignments[id];
        }
        return {
          ...current,
          tabs: dictionary(s?.tabs ?? {}),
          panel: dictionary(s?.panel ?? {}),
          chat: dictionary(s?.chat ?? {}),
          chatDrafts: dictionary(s?.chatDrafts ?? {}),
          sendTargets: dictionary(s?.sendTargets ?? {}),
          pendingSends: dictionary(s?.pendingSends ?? {}),
          dismissedSends: dictionary(s?.dismissedSends ?? {}),
          highlight: null,
          dismissedUpdates: dictionary(s?.dismissedUpdates ?? {}),
          assignments,
          goalZoom: s?.goalZoom === 1 || s?.goalZoom === 3 ? s.goalZoom : 2,
        };
      },
    },
  ),
);
export function clearWorkstreamDraftAssignment(id: string) {
  useWorkstreamDrafts.setState((s) => {
    if (!Object.hasOwn(s.assignments, id)) return s;
    const assignments = dictionary(s.assignments);
    delete assignments[id];
    return { assignments };
  });
}
