import type { HeldMachinePick } from "@t3tools/client-runtime/machine-pick";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "./lib/storage";

interface MachinePickStore {
  /** Per thread key, the machine its next message moves the thread to. */
  readonly picks: Readonly<Record<string, HeldMachinePick>>;
  /** Per thread key, the failed move whose message already came back to the composer. */
  readonly returned: Readonly<Record<string, string>>;
  readonly setPick: (threadKey: string, pick: HeldMachinePick | null) => void;
  readonly markReturned: (threadKey: string, handoffId: string) => void;
}

/** A machine pick held in a started thread's draft on this device, as a model pick is. */
const useMachinePickStore = create<MachinePickStore>()(
  persist(
    (set) => ({
      picks: {},
      returned: {},
      setPick: (threadKey, pick) =>
        set((state) => {
          if (pick === null) {
            if (state.picks[threadKey] === undefined) return state;
            const { [threadKey]: _cleared, ...picks } = state.picks;
            return { picks };
          }
          return { picks: { ...state.picks, [threadKey]: pick } };
        }),
      markReturned: (threadKey, handoffId) =>
        set((state) => ({ returned: { ...state.returned, [threadKey]: handoffId } })),
    }),
    {
      name: "t3code:composer-machine-picks:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
    },
  ),
);

export function useHeldMachinePick(threadKey: string | null): HeldMachinePick | null {
  return useMachinePickStore((state) =>
    threadKey === null ? null : (state.picks[threadKey] ?? null),
  );
}

export function useReturnedMoveHandoffId(threadKey: string | null): string | undefined {
  return useMachinePickStore((state) =>
    threadKey === null ? undefined : state.returned[threadKey],
  );
}

export function setHeldMachinePick(threadKey: string, pick: HeldMachinePick | null): void {
  useMachinePickStore.getState().setPick(threadKey, pick);
}

export function markMoveMessageReturned(threadKey: string, handoffId: string): void {
  useMachinePickStore.getState().markReturned(threadKey, handoffId);
}
