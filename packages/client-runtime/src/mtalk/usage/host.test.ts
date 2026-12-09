import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { usageHostWriter } from "./host.ts";
const cedar = EnvironmentId.make("cedar");
const birch = EnvironmentId.make("birch");
it("uses only writable connected Macs with permission, preferring the primary Mac on web", () => {
  const mac = (writable?: boolean, phase = "connected") => ({
    connection: { phase },
    serverConfig: writable === undefined ? {} : { mtalkUsageHostWritable: writable },
  });
  const all = new Map([
    [cedar, mac(true)],
    [birch, mac(true)],
  ]);
  expect(usageHostWriter(all, () => true, birch)).toBe(birch);
  for (const unavailable of [mac(false), mac(undefined), mac(true, "disconnected")]) {
    all.set(birch, unavailable);
    expect(usageHostWriter(all, () => true, birch)).toBe(cedar);
  }
  all.set(birch, mac(true));
  expect(usageHostWriter(all, (id) => id === cedar, birch)).toBe(cedar);
  expect(usageHostWriter(all, () => false, birch)).toBeNull();
});

it("tries the preferred gatherer first and falls back sequentially after a failed request", async () => {
  const { gatherUsageFromHost } = await import("./gathering.ts");
  const presentations = new Map(
    [cedar, birch].map((id) => [
      id,
      {
        entry: { target: { label: id } },
        connection: { phase: "connected" },
        serverConfig: {
          providers: [],
          mtalkUsageGathering: true,
          mtalkUsageHost: {
            version: 1,
            environmentId: cedar,
            label: "Cedar",
            savedAt: "2026-12-08T12:00:00Z",
          },
        },
      },
    ]),
  );
  const calls: string[] = [];
  expect(
    await gatherUsageFromHost(
      presentations,
      async (id) => {
        calls.push(id);
        return id === birch;
      },
      () => true,
    ),
  ).toBe(birch);
  expect(calls).toEqual([cedar, birch]);
  calls.length = 0;
  expect(
    await gatherUsageFromHost(
      presentations,
      async (id) => {
        calls.push(id);
        return true;
      },
      () => true,
    ),
  ).toBe(cedar);
  expect(calls).toEqual([cedar]);
  calls.length = 0;
  expect(
    await gatherUsageFromHost(
      presentations,
      async (id) => {
        calls.push(id);
        return true;
      },
      () => false,
    ),
  ).toBeNull();
  expect(calls).toEqual([]);
});

it("starts no gathering while backgrounded and aborts an in-flight request when the viewer leaves", async () => {
  const { startUsageGathering } = await import("./gathering.ts");
  vi.useFakeTimers();
  let foreground = false;
  let notify: () => void = () => {};
  const gather = vi.fn(
    async (_id, signal: AbortSignal) =>
      new Promise<boolean>((resolve) =>
        signal.addEventListener("abort", () => resolve(false), { once: true }),
      ),
  );
  const stop = startUsageGathering({
    presentations: () =>
      new Map([
        [
          cedar,
          {
            entry: { target: { label: "Cedar" } },
            connection: { phase: "connected" },
            serverConfig: { providers: [], mtalkUsageGathering: true },
          },
        ],
      ]),
    gather,
    foreground: () => foreground,
    onForegroundChange: (listener) => {
      notify = listener;
      return () => {};
    },
  });
  try {
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(gather).not.toHaveBeenCalled();
    foreground = true;
    notify();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(gather).toHaveBeenCalledTimes(1);
    const signal = gather.mock.calls[0]![1];
    foreground = false;
    notify();
    expect(signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(gather).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    vi.useRealTimers();
  }
});

it("changes gathering demand only for connected gatherers or the preferred host", async () => {
  const { usageGatheringKey } = await import("./gathering.ts");
  const config = { providers: [], mtalkUsageGathering: true };
  const presentation = {
    entry: { target: { label: "Cedar" } },
    connection: { phase: "connected" },
    serverConfig: config,
  };
  const initial = new Map([[cedar, presentation]]);
  const key = usageGatheringKey(initial);
  expect(
    usageGatheringKey(
      new Map([
        [
          cedar,
          {
            ...presentation,
            serverConfig: {
              ...config,
              mtalkFleetUsage: { version: 1, gatheredAt: null, machines: [] },
            },
          },
        ],
      ]),
    ),
  ).toBe(key);
  expect(
    usageGatheringKey(
      new Map([[cedar, { ...presentation, connection: { phase: "disconnected" } }]]),
    ),
  ).not.toBe(key);
  expect(
    usageGatheringKey(
      new Map([
        [
          cedar,
          {
            ...presentation,
            serverConfig: {
              ...config,
              mtalkUsageHost: {
                version: 1,
                environmentId: birch,
                label: "Birch",
                savedAt: "2026-12-08T12:00:00Z",
              },
            },
          },
        ],
      ]),
    ),
  ).not.toBe(key);
});
