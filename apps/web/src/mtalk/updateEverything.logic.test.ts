import { EnvironmentId, type MtalkUpdateCheckResult } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  describeUpdateEverything,
  resolveRestoredRetry,
  resolveUpdateRunMachineStatus,
  type UpdateRunMachine,
} from "~/components/sidebar/updateEverything.logic";
import { createMtalkAppUpdatePoller, APP_UPDATE_INTERVAL_MS } from "./appUpdatePoller";
import { createMtalkAppUpdateStorage, MTALK_APP_UPDATE_RESULT_KEY } from "./appUpdateRecovery";
import {
  applyAndWaitForMtalkUpdate,
  runMtalkAppUpdates,
  getMtalkAppUpdateToast,
  appUpdateClock,
  APP_APPLY_TIMEOUT_MS,
  APP_LANDING_TIMEOUT_MS,
  APP_CHECK_RETRY_MS,
  type AppUpdateDependencies,
  type SavedMtalkAppUpdate,
} from "./appUpdateRunner";
import {
  collectMtalkAppUpdates,
  type MtalkAppUpdateMachine,
  type MtalkAppCheck,
  type MtalkAppUpdateTarget,
} from "./updateEverything.logic";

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
        { environmentId: EnvironmentId.make("manual"), label: "manual", providers: ["Codex"] },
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
        { environmentId: EnvironmentId.make("remote"), label: "remote", providers: ["Claude"] },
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
      appStarted: true,
      server: null,
      handedOffVersion: null,
      startedAt: 0,
      result: null,
      failure: null,
      providerFailure: null,
    };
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
    machine("local", {
      check: success({ ...check, current: { ...check.current, releaseTag: "local-abc" } }),
    }),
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
  expect(targets).toEqual([]);
  expect(skipped.map(({ label, reason }) => [label, reason])).toEqual([
    ["local", "local build"],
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
        { environmentId: EnvironmentId.make("current"), label: "current", providers: ["Codex"] },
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

function runner() {
  const applying = Promise.withResolvers<{ started: boolean; message: string }>();
  let listener: (connected: boolean) => void = () => {};
  const stopNudge = vi.fn();
  const unsubscribe = vi.fn();
  const deps = {
    clock: appUpdateClock,
    apply: vi.fn(() => applying.promise),
    check: vi.fn<AppUpdateDependencies["check"]>(async () => landed),
    subscribe: (_id: EnvironmentId, next: typeof listener) => {
      listener = next;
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
    h.emit(true);
    await time.advance(APP_CHECK_RETRY_MS);
    expect(done).not.toHaveBeenCalled();
    expect(h.deps.check).not.toHaveBeenCalled();
    h.emit(false);
    h.emit(true);
    expect(await result).toEqual({ started: true, failure: null });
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
    h.emit(false);
    h.emit(true);
    await time.advance(0);
    expect(h.deps.check).toHaveBeenCalledOnce();
    await time.advance(APP_CHECK_RETRY_MS - 1);
    expect(h.deps.check).toHaveBeenCalledOnce();
    await time.advance(1);
    expect(await result).toEqual({ started: true, failure: null });
    expect(h.deps.check).toHaveBeenCalledTimes(2);
  });

  it("ignores an in-flight check if the Mac disconnects again and verifies the next reconnect", async () => {
    using time = fakeClock();
    const h = runner();
    const checking = Promise.withResolvers<MtalkAppCheck>();
    h.deps.check.mockReturnValueOnce(checking.promise);
    const done = vi.fn();
    const result = applyAndWaitForMtalkUpdate(target, h.deps);
    void result.then(done);
    h.applying.resolve({ started: true, message: "restarting" });
    await time.advance(0);
    h.emit(false);
    h.emit(true);
    h.emit(false);
    checking.resolve(landed);
    await time.advance(0);
    expect(done).not.toHaveBeenCalled();
    h.emit(true);
    expect(await result).toEqual({ started: true, failure: null });
    expect(h.deps.check).toHaveBeenCalledTimes(2);
  });

  it("starts the ten-minute landing deadline only after apply reports started", async () => {
    using time = fakeClock();
    const h = runner();
    const done = vi.fn();
    const result = applyAndWaitForMtalkUpdate(target, h.deps);
    void result.then(done);
    await time.advance(APP_LANDING_TIMEOUT_MS + 1);
    expect(done).not.toHaveBeenCalled();
    expect(h.deps.nudgeReconnect).not.toHaveBeenCalled();
    h.applying.resolve({ started: true, message: "restarting" });
    await time.advance(0);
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
    const result = applyAndWaitForMtalkUpdate(target, h.deps);
    await time.advance(APP_APPLY_TIMEOUT_MS);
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

  it("resumes a saved local update by waiting for connection before checking", async () => {
    using time = fakeClock();
    const h = runner();
    const result = applyAndWaitForMtalkUpdate(target, h.deps, true);
    await time.advance(0);
    expect(h.deps.apply).not.toHaveBeenCalled();
    expect(h.deps.check).not.toHaveBeenCalled();
    h.emit(true);
    expect(await result).toEqual({ started: true, failure: null });
  });
});

it("runs providers, remotes, then this Mac and persists all earlier failures before applying locally", async () => {
  const events: string[] = [];
  const providerFailures = ["Codex failed", "Claude failed"].map((message) => ({
    environmentId: EnvironmentId.make("remote"),
    label: "Remote",
    message,
  }));
  let saved: SavedMtalkAppUpdate | null = null;
  const failures = await runMtalkAppUpdates({
    targets: [
      target,
      { ...target, environmentId: EnvironmentId.make("remote"), label: "Remote", local: false },
    ],
    now: () => 0,
    updateProviders: async () => {
      events.push("providers");
      return providerFailures;
    },
    applyAndWait: async (machine) => {
      events.push(machine.label);
      if (machine.local)
        expect(saved).toMatchObject({
          target,
          failures: [
            ...providerFailures,
            {
              environmentId: EnvironmentId.make("remote"),
              label: "Remote",
              message: "remote rollback",
            },
          ],
        });
      return { started: false, failure: machine.local ? "apply refused" : "remote rollback" };
    },
    save: (record) => {
      events.push("save");
      saved = record;
    },
    clearSaved: () => {
      events.push("clear");
      saved = null;
    },
    beforeLocalRestart: (failures) => {
      events.push("report failures");
      expect(failures).toHaveLength(3);
    },
    startApps: () => {},
    startApp: () => {},
    settleApp: () => {},
  });
  expect(events).toEqual(["providers", "Remote", "report failures", "save", "This Mac", "clear"]);
  expect(saved).toBeNull();
  expect(failures.map((failure) => failure.message)).toEqual([
    "Codex failed",
    "Claude failed",
    "remote rollback",
    "apply refused",
  ]);
});

it("consumes only fresh, valid fork-owned recovery records once", () => {
  const values = new Map<string, string>([["t3code:update-everything-result:v1", "upstream"]]);
  const storage = createMtalkAppUpdateStorage(
    {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => {
        values.set(key, value);
      },
      removeItem: (key) => {
        values.delete(key);
      },
    },
    () => 1_000_000,
  );
  const record: SavedMtalkAppUpdate = {
    savedAt: 1_000_000,
    target,
    failures: [
      { environmentId: target.environmentId, label: "This Mac", message: "provider failed" },
    ],
  };
  storage.save(record);
  expect(values.has(MTALK_APP_UPDATE_RESULT_KEY)).toBe(true);
  expect(storage.take()).toEqual(record);
  expect(storage.take()).toBeNull();
  storage.save({ ...record, savedAt: -10_000_000 });
  expect(storage.take()).toBeNull();
  values.set(MTALK_APP_UPDATE_RESULT_KEY, "bad json");
  expect(storage.take()).toBeNull();
  expect(values.get("t3code:update-everything-result:v1")).toBe("upstream");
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
