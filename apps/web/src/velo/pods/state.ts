import { createPodCommands } from "@t3tools/client-runtime/velo/podRpc";
import { choosePodOrganizer } from "@t3tools/client-runtime/velo/pods";
import type { EnvironmentId, PodArea, PodOrganizerStatus, PodThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import { connectionAtomRuntime } from "../../connection/runtime";

export const podCommands = createPodCommands(connectionAtomRuntime);

export interface PodOrganizeFeedback {
  readonly placedCount: number;
  readonly areasCount: number;
  readonly ran: boolean;
  readonly at: number;
  readonly error?: boolean;
}

interface PodsStoreState {
  readonly statuses: ReadonlyMap<EnvironmentId, PodOrganizerStatus>;
  readonly areas: ReadonlyArray<PodArea>;
  readonly organizerId: EnvironmentId | null;
  readonly organizing: boolean;
  readonly lastFeedback: PodOrganizeFeedback | null;
  readonly runOrganizeNow: ((force?: boolean) => Promise<PodOrganizeFeedback | null>) | null;
  readonly refreshStatuses: (() => Promise<void>) | null;
  readonly recordOptOut:
    | ((threads: readonly PodThreadRef[], optedOut: boolean) => Promise<void>)
    | null;
}

export const usePodsStore = create<PodsStoreState>(() => ({
  statuses: new Map(),
  areas: [],
  organizerId: null,
  organizing: false,
  lastFeedback: null,
  runOrganizeNow: null,
  refreshStatuses: null,
  recordOptOut: null,
}));

export function resolvePodOrganizerFromStore(
  statuses: ReadonlyMap<EnvironmentId, PodOrganizerStatus>,
  connected: readonly EnvironmentId[],
  operable: ReadonlySet<EnvironmentId>,
): EnvironmentId | null {
  const online = [...statuses]
    .filter(([id]) => connected.includes(id))
    .map(([id, status]) => ({ id, status }));
  return choosePodOrganizer(online, operable)?.id ?? null;
}

export async function recordPodOptOut(
  threads: readonly PodThreadRef[],
  optedOut: boolean,
): Promise<void> {
  if (threads.length === 0) return;
  const handler = usePodsStore.getState().recordOptOut;
  if (handler) await handler(threads, optedOut);
}
