import { EnvironmentId, type MtalkUpdateCheckResult, ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  describeUpdateEverything,
  resolveRestoredRetry,
  resolveUpdateRunMachineStatus,
  type UpdateRunMachine,
} from "~/components/sidebar/updateEverything.logic";
import { createMtalkAppUpdatePoller, APP_UPDATE_INTERVAL_MS } from "./appUpdate.logic";
import {
  applyAndWaitForMtalkUpdate,
  runMtalkAppUpdates,
  getMtalkAppUpdateToast,
  appUpdateClock,
  APP_APPLY_TIMEOUT_MS,
  APP_LANDING_TIMEOUT_MS,
  APP_CHECK_RETRY_MS,
  type AppUpdateDependencies,
} from "./appUpdate.logic";
import {
  collectMtalkAppUpdates,
  type MtalkAppUpdateMachine,
  type MtalkAppCheck,
  type MtalkAppUpdateTarget,
} from "./appUpdate.logic";

const CODEX = ProviderDriverKind.make("codex");
const CLAUDE = ProviderDriverKind.make("claudeAgent");

const check: MtalkUpdateCheckResult = {
  current: {
    releaseTag: "old",
    commit: null,
    builtAt: null,
    releaseRepo: "markwai/mTalk",
    arch: "arm64",
    platform: "darwin",
    canSelfUpdate: true,
  },
  latestTag: "fleet-new",
  latestTitle: null,
  latestPublishedAt: null,
  latestNotes: null,
  releaseUrl: null,
  assetUrl: null,
  checksumsUrl: null,
  updateAvailable: true,
  checkedAt: "2026-12-10T00:00:00Z",
};

const machine = (
  name: string,
  overrides: Partial<MtalkAppUpdateMachine> = {},
): MtalkAppUpdateMachine => ({
  environmentId: EnvironmentId.make(name),
  label: name,
  connected: true,
  permission: "allowed",
  local: false,
  check: { status: "success", value: check },
  ...overrides,
});

const success = (value: MtalkUpdateCheckResult = check): MtalkAppCheck => ({
  status: "success",
  value,
});

describe("mTalk update everything", () => {
  it("collects connected eligible Macs and orders remote updates before the primary in both clients", () => {
    const { targets, skipped } = collectMtalkAppUpdates([
      machine("primary", { local: true }),
      machine("remote"),
      machine("offline", { connected: false }),
      machine("current", { check: success({ ...check, updateAvailable: false }) }),
      machine("linux", {
        check: success({ ...check, current: { ...check.current, platform: "linux" } }),
      }),
    ]);
    expect(targets.map(({ label, tag }) => [label, tag])).toEqual([
      ["remote", "fleet-new"],
      ["primary", "fleet-new"],
    ]);
    expect(skipped).toEqual([]);
  });

  it("lists manual and unauthorized hosts as skipped, including alongside their providers", () => {
    const plan = collectMtalkAppUpdates([
      machine("manual", {
        check: success({ ...check, current: { ...check.current, canSelfUpdate: false } }),
      }),
      machine("denied", { permission: "denied" }),
      machine("disconnected-denied", { connected: false, permission: "denied" }),
    ]);
    expect(plan.targets).toEqual([]);
    expect(plan.skipped.map(({ label, reason }) => [label, reason])).toEqual([
      ["manual", "needs a manual update"],
      ["denied", "no permission"],
    ]);
    const view = describeUpdateEverything({
      localVersion: null,
      localMachines: [],
      servers: [],
      appUpdates: [],
      skipped: plan.skipped,
      providerMachines: [
        {
          environmentId: EnvironmentId.make("manual"),
          label: "manual",
          candidates: [{ driver: CODEX }],
        },
      ],
    });
    expect(view.rows.find(({ label }) => label === "manual")).toMatchObject({
      skipped: "needs a manual update",
      providers: ["Codex"],
    });
  });

  it("merges release tags and provider updates into one row per machine", () => {
    const { targets } = collectMtalkAppUpdates([
      machine("primary", { local: true }),
      machine("remote"),
    ]);
    const view = describeUpdateEverything({
      localVersion: null,
      localMachines: [],
      servers: [],
      appUpdates: targets,
      skipped: [],
      providerMachines: [
        {
          environmentId: EnvironmentId.make("remote"),
          label: "remote",
          candidates: [{ driver: CLAUDE }],
        },
      ],
    });
    expect(view.rows).toEqual([
      {
        environmentId: EnvironmentId.make("remote"),
        label: "remote",
        app: "desktop-app",
        appTag: "fleet-new",
        skipped: null,
        providers: ["Claude"],
      },
      {
        environmentId: EnvironmentId.make("primary"),
        label: "primary",
        app: "this-app",
        appTag: "fleet-new",
        skipped: null,
        providers: [],
      },
    ]);
  });

  it("keeps app rows pending until settled and out of upstream server retries", () => {
    const row: UpdateRunMachine = {
      environmentId: EnvironmentId.make("remote"),
      label: "remote",
      updatesProviders: true,
      appTag: "fleet-new",
      appStage: "restarting",
      server: null,
      handedOffVersion: null,
      startedAt: 0,
      result: null,
      failure: null,
      providerFailure: null,
    };
    expect(
      resolveUpdateRunMachineStatus({ ...row, appStage: "downloading" }, "servers", {
        status: "idle",
      }),
    ).toBe("downloading");
    expect(resolveUpdateRunMachineStatus(row, "servers", { status: "idle" })).toBe("restarting");
    expect(
      resolveUpdateRunMachineStatus({ ...row, result: "failed" }, "servers", { status: "idle" }),
    ).toBe("failed");
    expect(resolveRestoredRetry({ ...row, result: "failed" }, [])).toBeNull();
  });
});

it("skips only applicable app updates and keeps provider-only plans unchanged", () => {
  const { targets, skipped } = collectMtalkAppUpdates([
    machine("pending", { permission: "pending" }),
    machine("unloaded", { permission: "pending", check: null }),
    machine("unloaded-denied", { permission: "denied", check: null }),
    machine("local", {
      check: success({ ...check, current: { ...check.current, releaseTag: "local-abc" } }),
    }),
    machine("current-local", {
      check: success({
        ...check,
        updateAvailable: false,
        current: { ...check.current, releaseTag: "local-abc" },
      }),
    }),
    machine("denied-failed", { permission: "denied", check: { status: "failed" } }),
    machine("failed", { check: { status: "failed" } }),
    machine("current-manual", {
      check: success({
        ...check,
        updateAvailable: false,
        current: { ...check.current, canSelfUpdate: false },
      }),
    }),
    machine("current-denied", {
      permission: "denied",
      check: success({ ...check, updateAvailable: false }),
    }),
  ]);
  expect(targets.map(({ label }) => label)).toEqual(["local"]);
  expect(skipped.map(({ label, reason }) => [label, reason])).toEqual([
    ["denied-failed", "could not check for updates"],
    ["failed", "could not check for updates"],
  ]);
  const plan = collectMtalkAppUpdates([
    machine("current", { check: success({ ...check, updateAvailable: false }) }),
    machine("unknown", { check: null, permission: "pending" }),
  ]);
  expect(plan).toEqual({ targets: [], skipped: [] });
  expect(
    describeUpdateEverything({
      localVersion: null,
      localMachines: [],
      servers: [],
      appUpdates: plan.targets,
      skipped: plan.skipped,
      providerMachines: [
        {
          environmentId: EnvironmentId.make("current"),
          label: "current",
          candidates: [{ driver: CODEX }],
        },
      ],
    }).rows,
  ).toEqual([
    {
      environmentId: EnvironmentId.make("current"),
      label: "current",
      app: null,
      skipped: null,
      providers: ["Codex"],
    },
  ]);
});

function fakeClock() {
  vi.useFakeTimers({ now: 0 });
  return {
    [Symbol.dispose]: () => vi.useRealTimers(),
    advance: (ms: number) => vi.advanceTimersByTimeAsync(ms),
  };
}

const target: MtalkAppUpdateTarget = {
  environmentId: EnvironmentId.make("this-mac"),
  label: "This Mac",
  tag: "fleet-new",
  local: true,
};
const landed = success({ ...check, current: { ...check.current, releaseTag: target.tag } });

function runner(initial = true) {
  const applying = Promise.withResolvers<Awaited<ReturnType<AppUpdateDependencies["apply"]>>>();
  let listener: (connected: boolean) => void = () => {};
  const stopNudge = vi.fn();
  const unsubscribe = vi.fn();
  const deps = {
    clock: appUpdateClock,
    apply: vi.fn(() => applying.promise),
    check: vi.fn<AppUpdateDependencies["check"]>(async () => landed),
    subscribe: (_id: EnvironmentId, next: typeof listener) => {
      listener = next;
      next(initial);
      return unsubscribe;
    },
    nudgeReconnect: vi.fn(() => stopNudge),
  } satisfies AppUpdateDependencies;
  return {
    deps,
    applying,
    emit: (connected: boolean) => listener(connected),
    stopNudge,
    unsubscribe,
  };
}

describe("app update runner", () => {
  it("does not accept a new tag before disconnect, then lands after disconnect and reconnect", async () => {
    using time = fakeClock();
    const h = runner();
    const done = vi.fn();
    const result = applyAndWaitForMtalkUpdate(target, h.deps);
    void result.then(done);
    h.applying.resolve({ started: true, message: "restarting" });
    await time.advance(0);
    h.emit(true);
    await time.advance(APP_CHECK_RETRY_MS);
    expect(done).not.toHaveBeenCalled();
    expect(h.deps.check).not.toHaveBeenCalled();
    h.emit(false);
    h.emit(true);
    expect(await result).toEqual({
      started: true,
      failure: null,
      check: landed.status === "success" ? landed.value : undefined,
    });
    expect(h.deps.check).toHaveBeenCalledOnce();
    expect(h.stopNudge).toHaveBeenCalledOnce();
    expect(h.unsubscribe).toHaveBeenCalledOnce();
  });

  it("fails decisively on the first different tag after reconnect, without retrying", async () => {
    using time = fakeClock();
    const h = runner();
    h.deps.check.mockResolvedValue(success());
    const result = applyAndWaitForMtalkUpdate(target, h.deps);
    h.applying.resolve({ started: true, message: "restarting" });
    await time.advance(0);
    h.emit(false);
    h.emit(true);
    expect(await result).toEqual({
      started: true,
      failure: "came back on old instead of fleet-new",
    });
    await time.advance(APP_CHECK_RETRY_MS);
    expect(h.deps.check).toHaveBeenCalledOnce();
    expect(h.stopNudge).toHaveBeenCalledOnce();
  });

  it("retries only failed checks on a slow cadence", async () => {
    using time = fakeClock();
    const h = runner();
    h.deps.check.mockResolvedValueOnce({ status: "failed" });
    const result = applyAndWaitForMtalkUpdate(target, h.deps);
    h.applying.resolve({ started: true, message: "restarting" });
    await time.advance(0);
    h.emit(false);
    h.emit(true);
    await time.advance(0);
    expect(h.deps.check).toHaveBeenCalledOnce();
    await time.advance(APP_CHECK_RETRY_MS - 1);
    expect(h.deps.check).toHaveBeenCalledOnce();
    await time.advance(1);
    expect(await result).toEqual({
      started: true,
      failure: null,
      check: landed.status === "success" ? landed.value : undefined,
    });
    expect(h.deps.check).toHaveBeenCalledTimes(2);
  });

  it("ignores the old check resolved after a newer reconnect, even with a different tag", async () => {
    using time = fakeClock();
    const h = runner();
    const old = Promise.withResolvers<MtalkAppCheck>();
    const newer = Promise.withResolvers<MtalkAppCheck>();
    h.deps.check.mockReturnValueOnce(old.promise).mockReturnValueOnce(newer.promise);
    const done = vi.fn();
    const result = applyAndWaitForMtalkUpdate(target, h.deps);
    void result.then(done);
    h.applying.resolve({ started: true, message: "restarting" });
    await time.advance(0);
    h.emit(false);
    h.emit(true);
    h.emit(false);
    h.emit(true);
    expect(h.deps.check).toHaveBeenCalledTimes(2);
    old.resolve(success());
    await time.advance(0);
    expect(done).not.toHaveBeenCalled();
    newer.resolve(landed);
    expect(await result).toMatchObject({ started: true, failure: null });
  });

  it("sends one check per reconnect even if the connection reports connected again", async () => {
    using time = fakeClock();
    const h = runner();
    void applyAndWaitForMtalkUpdate(target, h.deps);
    h.applying.resolve({ started: true, message: "restarting" });
    await time.advance(0);
    h.deps.check.mockReturnValue(new Promise(() => {}));
    h.emit(false);
    h.emit(true);
    h.emit(true);
    await time.advance(0);
    expect(h.deps.check).toHaveBeenCalledOnce();
  });

  it("starts the ten-minute landing deadline only after apply reports started", async () => {
    using time = fakeClock();
    const h = runner();
    const done = vi.fn();
    const result = applyAndWaitForMtalkUpdate(target, h.deps);
    void result.then(done);
    // Apply reports started just inside its own bound; that bound must not then cut the landing short.
    await time.advance(APP_APPLY_TIMEOUT_MS - 1);
    expect(done).not.toHaveBeenCalled();
    expect(h.deps.nudgeReconnect).not.toHaveBeenCalled();
    h.applying.resolve({ started: true, message: "restarting" });
    await time.advance(0);
    h.deps.check.mockReturnValue(new Promise(() => {}));
    h.emit(false);
    h.emit(true);
    await time.advance(APP_LANDING_TIMEOUT_MS - 1);
    expect(done).not.toHaveBeenCalled();
    await time.advance(1);
    expect(await result).toEqual({
      started: true,
      failure: "did not come back on fleet-new within 10 minutes after the restart started",
    });
    expect(h.stopNudge).toHaveBeenCalledOnce();
  });

  it("bounds download separately without claiming the Mac failed to return", async () => {
    using time = fakeClock();
    const h = runner();
    const done = vi.fn();
    const result = applyAndWaitForMtalkUpdate(target, h.deps);
    void result.then(done);
    await time.advance(APP_APPLY_TIMEOUT_MS - 1);
    expect(done).not.toHaveBeenCalled();
    await time.advance(1);
    expect(await result).toEqual({
      started: false,
      failure:
        "Download and preparation did not finish within 30 minutes; the update may still be running.",
    });
    expect(h.deps.nudgeReconnect).not.toHaveBeenCalled();
  });

  it.each(["failure", "not-started"])("preserves the server message for %s", async (kind) => {
    using _time = fakeClock();
    const h = runner();
    const result = applyAndWaitForMtalkUpdate(target, h.deps);
    if (kind === "failure") h.applying.reject(new Error("Checksum mismatch from server"));
    else h.applying.resolve({ started: false, message: "Checksum mismatch from server" });
    expect(await result).toEqual({ started: false, failure: "Checksum mismatch from server" });
  });
});

it.each(["providers", "remote", "none"])(
  "runs remotes in parallel after providers and gates this Mac on %s failures",
  async (failureAt) => {
    const events: string[] = [];
    const providerFailure = {
      environmentId: target.environmentId,
      label: "This Mac",
      message: "Codex failed",
    };
    const remote = {
      ...target,
      environmentId: EnvironmentId.make("remote"),
      label: "Remote",
      local: false,
    };
    const remote2 = { ...remote, environmentId: EnvironmentId.make("remote2"), label: "Remote 2" };
    const applying = Promise.withResolvers<{ started: boolean; failure: string | null }>();
    const applyAndWait = vi.fn(async (machine: MtalkAppUpdateTarget, onStarted: () => void) => {
      events.push(machine.label);
      onStarted();
      return machine === remote ? applying.promise : { started: true, failure: null };
    });
    const settle = vi.fn();
    const run = runMtalkAppUpdates({
      targets: [target, remote, remote2],
      updateProviders: async () => {
        events.push("providers");
        return failureAt === "providers" ? [providerFailure] : [];
      },
      applyAndWait,
      startApps: () => {},
      startApp: () => {},
      settleApp: settle,
    });
    await Promise.resolve();
    // Both remotes start concurrently while the first is still in flight; this Mac waits for both.
    expect(events).toEqual(["providers", "Remote", "Remote 2"]);
    applying.resolve({ started: true, failure: failureAt === "remote" ? "remote rollback" : null });
    const failures = await run;
    expect(events).toEqual(
      failureAt === "none"
        ? ["providers", "Remote", "Remote 2", "This Mac"]
        : ["providers", "Remote", "Remote 2"],
    );
    expect(failures.map(({ message }) => message)).toEqual(
      failureAt === "none"
        ? []
        : [
            failureAt === "providers" ? "Codex failed" : "remote rollback",
            "not started because earlier updates failed",
          ],
    );
    expect(settle).toHaveBeenLastCalledWith(
      target,
      failures,
      failureAt === "none"
        ? { started: true, failure: null }
        : { started: false, failure: "not started because earlier updates failed" },
    );
  },
);

it("ignores connection changes during download and uses the first synchronous landing state", async () => {
  using time = fakeClock();
  const h = runner(false);
  using subscription = vi.spyOn(h.deps, "subscribe");
  const result = applyAndWaitForMtalkUpdate(target, h.deps);
  h.emit(false);
  h.emit(true);
  expect(subscription).not.toHaveBeenCalled();
  h.applying.resolve({ started: true, message: "restarting" });
  await time.advance(0);
  expect(h.deps.check).not.toHaveBeenCalled();
  h.emit(true);
  expect(await result).toEqual({
    started: true,
    failure: null,
    check: landed.status === "success" ? landed.value : undefined,
  });
});

it("keeps the thirty-second retry floor across two reconnects", async () => {
  using time = fakeClock();
  const h = runner();
  h.deps.check.mockResolvedValueOnce({ status: "failed" });
  const result = applyAndWaitForMtalkUpdate(target, h.deps);
  h.applying.resolve({ started: true, message: "restarting" });
  await time.advance(0);
  h.emit(false);
  h.emit(true);
  await time.advance(0);
  h.emit(false);
  h.emit(true);
  h.emit(false);
  h.emit(true);
  await time.advance(APP_CHECK_RETRY_MS - 1);
  expect(h.deps.check).toHaveBeenCalledOnce();
  await time.advance(1);
  expect(await result).toEqual({
    started: true,
    failure: null,
    check: landed.status === "success" ? landed.value : undefined,
  });
});

describe("shared Mac checks", () => {
  it("retains a slow Mac result when a fast Mac finishes first, with two consumers sharing each request", async () => {
    using time = fakeClock();
    const slow = Promise.withResolvers<MtalkAppCheck>();
    const fast = EnvironmentId.make("fast");
    const slowId = EnvironmentId.make("slow");
    const results = new Map<EnvironmentId, MtalkAppCheck>();
    const check = vi.fn((id: EnvironmentId) =>
      id === slowId ? slow.promise : Promise.resolve(landed),
    );
    const poller = createMtalkAppUpdatePoller({
      check,
      clock: appUpdateClock,
      publish: (id, result) => {
        results.set(id, result);
      },
    });
    const release1 = poller.retain();
    poller.setConnected([fast, slowId]);
    const release2 = poller.retain();
    poller.setConnected([fast, slowId]);
    await time.advance(4_000);
    expect(check).toHaveBeenCalledTimes(2);
    expect(results.has(fast)).toBe(true);
    expect(results.has(slowId)).toBe(false);
    slow.resolve(success());
    await poller.refresh();
    expect(results.get(slowId)).toEqual(success());
    expect(check.mock.calls.filter(([id]) => id === slowId)).toHaveLength(1);
    release1();
    release2();
  });

  it("checks only newly connected Macs on changes, shares dialog refreshes and records failures", async () => {
    using time = fakeClock();
    const first = EnvironmentId.make("first");
    const second = EnvironmentId.make("second");
    const check = vi.fn(async (): Promise<MtalkAppCheck> => ({ status: "failed" }));
    const publish = vi.fn();
    const poller = createMtalkAppUpdatePoller({ check, clock: appUpdateClock, publish });
    const release = poller.retain();
    poller.setConnected([first]);
    await time.advance(4_000);
    poller.setConnected([first, second]);
    await time.advance(0);
    expect(check.mock.calls).toHaveLength(2);
    expect(publish).toHaveBeenCalledWith(first, { status: "failed" });
    await Promise.all([poller.refresh(), poller.refresh()]);
    expect(check).toHaveBeenCalledTimes(4);
    await time.advance(APP_UPDATE_INTERVAL_MS - 4_000);
    expect(check).toHaveBeenCalledTimes(6);
    release();
    await time.advance(APP_UPDATE_INTERVAL_MS);
    expect(check).toHaveBeenCalledTimes(6);
  });
});

it("surfaces blockedByActiveWork and activeTurnCount when active turns block an update", async () => {
  using time = fakeClock();
  const h = runner();
  const result = applyAndWaitForMtalkUpdate(target, h.deps);
  h.applying.resolve({
    started: false,
    message: "2 active agent turns running",
    blockedByActiveWork: true,
    activeTurnCount: 2,
  });
  await time.advance(0);
  expect(await result).toEqual({
    started: false,
    failure: "2 active agent turns running",
    blockedByActiveWork: true,
    activeTurnCount: 2,
  });
});

it("reports failure titles and all provider failures, and omits empty success descriptions", () => {
  expect(getMtalkAppUpdateToast([])).toEqual({ type: "success", title: "Updates finished" });
  const failures = ["Codex failed", "Claude failed"].map((message) => ({
    environmentId: target.environmentId,
    label: "This Mac",
    message,
  }));
  expect(getMtalkAppUpdateToast(failures, target)).toEqual({
    type: "error",
    title: "Some updates failed",
    description: "This Mac: Codex failed\nThis Mac: Claude failed\nThis Mac updated to fleet-new",
  });
});
