import type { EnvironmentId } from "@t3tools/contracts";
import { latestUsageHost } from "@t3tools/shared/mtalk/usage/host";

type GatherPresentations = ReadonlyMap<
  EnvironmentId,
  {
    readonly connection?: { readonly phase: string };
    readonly serverConfig: {
      readonly mtalkUsageHost?: unknown;
      readonly mtalkUsageGathering?: boolean;
    } | null;
  }
>;

export function usageGatheringKey(presentations: GatherPresentations): string {
  return JSON.stringify([
    latestUsageHost(presentations)?.environmentId ?? null,
    [...presentations]
      .filter(
        ([, p]) =>
          p.connection?.phase === "connected" && p.serverConfig?.mtalkUsageGathering === true,
      )
      .map(([id]) => id)
      .sort(),
  ]);
}

/** One viewer asks one host at a time; a failed preferred host is retried on the next cycle. */
export async function gatherUsageFromHost(
  presentations: GatherPresentations,
  gather: (environmentId: EnvironmentId) => Promise<boolean>,
  active: () => boolean,
): Promise<EnvironmentId | null> {
  const preferred = latestUsageHost(presentations)?.environmentId;
  const candidates = [...presentations]
    .filter(
      ([, p]) =>
        p.connection?.phase === "connected" && p.serverConfig?.mtalkUsageGathering === true,
    )
    .map(([id]) => id)
    .sort((a, b) => a.localeCompare(b));
  if (preferred && candidates.includes(preferred)) {
    candidates.splice(candidates.indexOf(preferred), 1);
    candidates.unshift(preferred);
  }
  for (const id of candidates) {
    if (!active()) return null;
    if (await gather(id)) return id;
  }
  return null;
}

/** Foreground demand ends immediately on teardown or on the platform going into the background. */
export function startUsageGathering(input: {
  readonly presentations: () => GatherPresentations;
  readonly gather: (environmentId: EnvironmentId, signal: AbortSignal) => Promise<boolean>;
  readonly foreground: () => boolean;
  readonly onForegroundChange: (listener: () => void) => () => void;
}) {
  let stopped = false;
  let running = false;
  let controller: AbortController | undefined;
  const active = () => !stopped && input.foreground();
  const tick = async () => {
    if (!active()) {
      controller?.abort();
      return;
    }
    if (running) return;
    running = true;
    try {
      await gatherUsageFromHost(
        input.presentations(),
        async (id) => {
          controller = new AbortController();
          const requestController = controller;
          const signal = requestController.signal;
          // oxlint-disable-next-line effecttsgo/global-timers -- Imperative React lifecycle adapter.
          const timeout = setTimeout(() => requestController.abort(), 90_000);
          try {
            return await input.gather(id, signal);
          } catch {
            return false;
          } finally {
            clearTimeout(timeout);
          }
        },
        active,
      );
    } finally {
      running = false;
    }
  };
  const unsubscribe = input.onForegroundChange(() => {
    void tick();
  });
  // oxlint-disable-next-line effecttsgo/global-timers -- Imperative React lifecycle adapter.
  const timer = setInterval(() => {
    void tick();
  }, 30_000);
  void tick();
  return () => {
    stopped = true;
    controller?.abort();
    clearInterval(timer);
    unsubscribe();
  };
}
