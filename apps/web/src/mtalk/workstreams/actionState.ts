import { dictionary } from "./dictionary";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { ScopedThreadRef, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { threadKey } from "@t3tools/client-runtime/mtalk/workstreams";
export const useWorkstreamDrafts = create(
  persist<{
    tabs: Record<string, readonly ScopedThreadRef[]>;
    panel: Record<string, string>;
    text: Record<string, string>;
    ask: Record<string, string>;
    targets: Record<string, string>;
    assignments: Record<string, { name: string; environmentId: EnvironmentId; threadId: ThreadId }>;
  }>(
    () => ({
      tabs: Object.create(null),
      panel: Object.create(null),
      text: Object.create(null),
      ask: Object.create(null),
      targets: Object.create(null),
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
          text: Object.assign(Object.create(null), s?.text),
          ask: Object.assign(Object.create(null), s?.ask),
          targets: Object.assign(Object.create(null), s?.targets),
          assignments: Object.create(null),
        };
      },
    },
  ),
);
export function fillReply(name: string, target: ScopedThreadRef, text?: string) {
  useWorkstreamDrafts.setState((s) => ({
    targets: dictionary(s.targets, {
      [name]: threadKey({ environmentId: target.environmentId, threadId: target.threadId }),
    }),
    ...(text !== undefined ? { text: dictionary(s.text, { [name]: text }) } : {}),
  }));
  document.getElementById(`workstream-reply-${name}`)?.focus();
}

export function clearWorkstreamDraftAssignment(id: string) {
  useWorkstreamDrafts.setState((s) => {
    if (!Object.hasOwn(s.assignments, id)) return s;
    const assignments = dictionary(s.assignments);
    delete assignments[id];
    return { assignments };
  });
}
