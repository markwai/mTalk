import { dictionary } from "./dictionary";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { ScopedThreadRef, EnvironmentId, ThreadId } from "@t3tools/contracts";
export const useWorkstreamDrafts = create(
  persist<{
    tabs: Record<string, readonly ScopedThreadRef[]>;
    panel: Record<string, string>;
    chat: Record<string, string>;
    dismissedUpdates: Record<string, readonly string[]>;
    assignments: Record<string, { name: string; environmentId: EnvironmentId; threadId: ThreadId }>;
  }>(
    () => ({
      tabs: Object.create(null),
      panel: Object.create(null),
      chat: Object.create(null),
      dismissedUpdates: Object.create(null),
      assignments: Object.create(null),
    }),
    {
      name: "mtalk:workstream-drafts:v1",
      partialize: (s) => ({ ...s, assignments: Object.create(null) }),
      merge: (saved, current) => {
        const s = saved as Partial<typeof current> | undefined;
        return {
          ...current,
          tabs: Object.assign(Object.create(null), s?.tabs),
          panel: Object.assign(Object.create(null), s?.panel),
          chat: Object.assign(Object.create(null), s?.chat),
          dismissedUpdates: Object.assign(Object.create(null), s?.dismissedUpdates),
          assignments: Object.create(null),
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
