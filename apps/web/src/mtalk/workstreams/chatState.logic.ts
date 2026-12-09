import type { ScopedThreadRef, EnvironmentId } from "@t3tools/contracts";
import { threadKey } from "@t3tools/client-runtime/mtalk/workstreams";

export function pruneWorkstreamTabs(
  tabs: readonly ScopedThreadRef[],
  machines: ReadonlyMap<EnvironmentId, { connection: { phase: string } }>,
  loaded: ReadonlySet<EnvironmentId>,
  members: readonly (ScopedThreadRef & { archivedAt?: unknown })[],
  openedHere: ReadonlySet<string> = new Set(),
) {
  return tabs.filter((tab) => {
    const machine = machines.get(tab.environmentId);
    if (!machine) return false;
    if (machine.connection.phase !== "connected" || !loaded.has(tab.environmentId)) return true;
    if (openedHere.has(threadKey(tab))) return true;
    return members.some((member) => threadKey(member) === threadKey(tab) && !member.archivedAt);
  });
}
