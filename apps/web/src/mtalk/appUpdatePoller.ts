import type { EnvironmentId } from "@t3tools/contracts";

import { appUpdateClock } from "./appUpdateRunner";
import type { MtalkAppCheck } from "./updateEverything.logic";

export const APP_UPDATE_INTERVAL_MS = 30 * 60_000;

export function createMtalkAppUpdatePoller(input: {
  readonly check: (environmentId: EnvironmentId) => Promise<MtalkAppCheck>;
  readonly publish: (environmentId: EnvironmentId, result: MtalkAppCheck) => void;
  readonly clock: typeof appUpdateClock;
}) {
  let consumers = 0;
  let initial = true;
  let connected = new Set<EnvironmentId>();
  let stopInitial = () => {};
  let stopInterval = () => {};
  const pending = new Map<EnvironmentId, Promise<void>>();
  const checkOne = (id: EnvironmentId) => {
    const existing = pending.get(id);
    if (existing) return existing;
    const result = input
      .check(id)
      .catch(() => ({ status: "failed" as const }))
      .then((result) => {
        input.publish(id, result);
        pending.delete(id);
      });
    pending.set(id, result);
    return result;
  };
  const refresh = () => Promise.all([...connected].map(checkOne));
  const tick = () => {
    void refresh();
    stopInterval = input.clock.schedule(tick, APP_UPDATE_INTERVAL_MS);
  };
  return {
    refresh,
    retain: () => {
      consumers += 1;
      if (consumers === 1) {
        initial = true;
        stopInitial = input.clock.schedule(() => {
          initial = false;
          void refresh();
        }, 4_000);
        stopInterval = input.clock.schedule(tick, APP_UPDATE_INTERVAL_MS);
      }
      return () => {
        consumers -= 1;
        if (consumers === 0) {
          stopInitial();
          stopInterval();
          connected = new Set();
        }
      };
    },
    setConnected: (ids: ReadonlyArray<EnvironmentId>) => {
      const newlyConnected = ids.filter((id) => !connected.has(id));
      connected = new Set(ids);
      if (consumers > 0 && !initial) for (const id of newlyConnected) void checkOne(id);
    },
  };
}
