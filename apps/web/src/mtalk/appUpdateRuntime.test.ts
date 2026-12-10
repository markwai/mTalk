import { EnvironmentId, MtalkRemoteError, type MtalkUpdateCheckResult } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { setUpdateEverythingRun } from "~/components/sidebar/updateEverythingRun";
import { toastManager } from "~/components/ui/toast";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  acquireMtalkAppUpdate,
  mtalkAppChecksAtom,
  mtalkAppUpdateDependencies,
  mtalkAppUpdateStorage,
  startMtalkAppUpdateLaunchNotice,
  createMtalkAppUpdateStorage,
  MTALK_APP_UPDATE_RESULT_KEY,
  checkMtalkAppUpdate,
  mtalkAppUpdatePoller,
} from "./appUpdateRuntime";
import {
  APP_LANDING_TIMEOUT_MS,
  APP_CHECK_RETRY_MS,
  applyAndWaitForMtalkUpdate,
  type SavedMtalkAppUpdate,
} from "./appUpdate.logic";

const mocks = vi.hoisted(() => ({ command: vi.fn() }));
vi.mock("@t3tools/client-runtime/state/runtime", async (original) => ({
  ...(await original<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand: mocks.command,
}));

const target = {
  environmentId: EnvironmentId.make("local-mac"),
  label: "This Mac",
  local: true,
  tag: "new",
  previousTag: "old",
};
const check: MtalkUpdateCheckResult = {
  current: {
    releaseTag: "new",
    commit: null,
    builtAt: null,
    releaseRepo: "markwai/mTalk",
    arch: "arm64",
    platform: "darwin",
    canSelfUpdate: true,
  },
  latestTag: "new",
  latestTitle: null,
  latestPublishedAt: null,
  latestNotes: null,
  releaseUrl: null,
  assetUrl: null,
  checksumsUrl: null,
  updateAvailable: false,
  checkedAt: "2026-12-10T00:00:00Z",
};
function setup() {
  mocks.command.mockReset();
  appAtomRegistry.set(mtalkAppChecksAtom, new Map());
  setUpdateEverythingRun(() => null);
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
  return { values, storage };
}
function timers() {
  vi.useFakeTimers({ now: 0 });
  return { [Symbol.dispose]: () => vi.useRealTimers() };
}
function localStorage(storage: Storage | ReturnType<typeof setup>["storage"]) {
  vi.stubGlobal("window", { localStorage: storage });
  return { [Symbol.dispose]: () => vi.unstubAllGlobals() };
}

it("excludes Settings and update-everything applies in both directions and while a run remains active", () => {
  setup();
  const releaseSettings = acquireMtalkAppUpdate("settings");
  expect(releaseSettings).not.toBeNull();
  expect(acquireMtalkAppUpdate("everything")).toBeNull();
  releaseSettings?.();
  const releaseEverything = acquireMtalkAppUpdate("everything");
  expect(releaseEverything).not.toBeNull();
  expect(acquireMtalkAppUpdate("settings")).toBeNull();
  releaseEverything?.();
  setUpdateEverythingRun(() => ({
    localVersion: null,
    phase: "providers",
    restartAt: null,
    machines: [],
  }));
  try {
    expect(acquireMtalkAppUpdate("settings")).toBeNull();
    expect(acquireMtalkAppUpdate("everything")).toBeNull();
  } finally {
    setUpdateEverythingRun(() => null);
  }
});

it("keeps the typed RPC Failure's server message when apply fails", async () => {
  setup();
  mocks.command.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new MtalkRemoteError({ message: "Server checksum mismatch" }))),
  );
  await expect(
    mtalkAppUpdateDependencies.apply(target, new AbortController().signal),
  ).rejects.toThrow("Server checksum mismatch");
});

it("starts landing when the apply reply is lost", async () => {
  setup();
  using _time = timers();
  mocks.command.mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
  let connect = (_connected: boolean) => {};
  using _connection = vi
    .spyOn(mtalkAppUpdateDependencies, "subscribe")
    .mockImplementation((_id, listener) => {
      connect = listener;
      listener(true);
      return () => {};
    });
  using nudge = vi.spyOn(mtalkAppUpdateDependencies, "nudgeReconnect").mockReturnValue(() => {});
  const result = applyAndWaitForMtalkUpdate(target, mtalkAppUpdateDependencies);
  await vi.advanceTimersByTimeAsync(0);
  expect(nudge).toHaveBeenCalledOnce();
  mocks.command.mockResolvedValue(AsyncResult.success(check));
  connect(false);
  connect(true);
  expect(await result).toEqual({ started: true, failure: null });
});

it.each(["wrong shape", "future", "stale"])(
  "removes %s records without retaining the lock",
  (kind) => {
    const h = setup();
    using _window = localStorage(h.storage);
    using _time = timers();
    const record = {
      target,
      previousTag: "old",
      savedAt: kind === "future" ? 1 : -3_600_000,
      failures: [],
    };
    h.values.set(
      MTALK_APP_UPDATE_RESULT_KEY,
      JSON.stringify(kind === "wrong shape" ? { savedAt: 0, target } : record),
    );
    startMtalkAppUpdateLaunchNotice();
    expect(h.values.has(MTALK_APP_UPDATE_RESULT_KEY)).toBe(false);
    const release = acquireMtalkAppUpdate("settings");
    expect(release).not.toBeNull();
    release?.();
  },
);

it("reads without deleting, and clears only the same record", () => {
  const h = setup();
  const storage = createMtalkAppUpdateStorage(h.storage, () => 1_000);
  const saved: SavedMtalkAppUpdate = { target, previousTag: "old", savedAt: 1_000, failures: [] };
  storage.save(saved);
  expect(storage.read()).toEqual(saved);
  expect(storage.read()).toEqual(saved);
  const newer = { ...saved, savedAt: 1_001 };
  storage.save(newer);
  storage.clear(saved);
  expect(h.values.get(MTALK_APP_UPDATE_RESULT_KEY)).toBe(JSON.stringify(newer));
  storage.clear(newer);
  expect(h.values.has(MTALK_APP_UPDATE_RESULT_KEY)).toBe(false);
});

it.each(["new", "third", "old"])(
  "holds recovery until terminal result %s is shown, then clears and releases",
  async (tag) => {
    const h = setup();
    using _window = localStorage(h.storage);
    using _time = timers();
    const stopNudge = vi.fn();
    using _nudge = vi
      .spyOn(mtalkAppUpdateDependencies, "nudgeReconnect")
      .mockReturnValue(stopNudge);
    let connect = (_connected: boolean) => {};
    using subscribe = vi
      .spyOn(mtalkAppUpdateDependencies, "subscribe")
      .mockImplementation((_id, listener) => {
        connect = listener;
        listener(false);
        return () => {};
      });
    mocks.command.mockResolvedValue(
      AsyncResult.success({ ...check, current: { ...check.current, releaseTag: tag } }),
    );
    const saved: SavedMtalkAppUpdate = {
      savedAt: 0,
      target,
      previousTag: "old",
      failures: [
        { environmentId: target.environmentId, label: "This Mac", message: "Codex failed" },
      ],
    };
    mtalkAppUpdateStorage().save(saved);
    let recordPresentAtToast = false;
    using toast = vi.spyOn(toastManager, "add").mockImplementation(() => {
      recordPresentAtToast = h.values.has(MTALK_APP_UPDATE_RESULT_KEY);
      return "toast";
    });
    startMtalkAppUpdateLaunchNotice();
    startMtalkAppUpdateLaunchNotice();
    expect(subscribe).toHaveBeenCalledOnce();
    expect(acquireMtalkAppUpdate("settings")).toBeNull();
    expect(h.values.has(MTALK_APP_UPDATE_RESULT_KEY)).toBe(true);
    connect(true);
    await vi.advanceTimersByTimeAsync(0);
    if (tag === "old") {
      expect(toast).not.toHaveBeenCalled();
      expect(acquireMtalkAppUpdate("settings")).toBeNull();
      await vi.advanceTimersByTimeAsync(APP_LANDING_TIMEOUT_MS);
    }
    expect(toast).toHaveBeenCalledOnce();
    expect(recordPresentAtToast).toBe(true);
    expect(h.values.has(MTALK_APP_UPDATE_RESULT_KEY)).toBe(false);
    expect(stopNudge).toHaveBeenCalledOnce();
    const release = acquireMtalkAppUpdate("settings");
    expect(release).not.toBeNull();
    release?.();
  },
);

it("releases recovery if a runner dependency throws", async () => {
  const h = setup();
  using _window = localStorage(h.storage);
  using _time = timers();
  mtalkAppUpdateStorage().save({ target, previousTag: "old", savedAt: 0, failures: [] });
  using _subscribe = vi.spyOn(mtalkAppUpdateDependencies, "subscribe").mockImplementation(() => {
    throw new Error("subscribe failed");
  });
  startMtalkAppUpdateLaunchNotice();
  await vi.advanceTimersByTimeAsync(0);
  const release = acquireMtalkAppUpdate("settings");
  expect(release).not.toBeNull();
  release?.();
});

it("shares a runner and poller check and keeps an aborted verification out of cached state", async () => {
  setup();
  const checking =
    Promise.withResolvers<ReturnType<typeof AsyncResult.success<MtalkUpdateCheckResult>>>();
  mocks.command.mockReturnValue(checking.promise);
  mtalkAppUpdatePoller.setConnected([target.environmentId]);
  const runner = checkMtalkAppUpdate(target.environmentId, new AbortController().signal);
  const poller = mtalkAppUpdatePoller.refresh();
  expect(mocks.command).toHaveBeenCalledOnce();
  checking.resolve(AsyncResult.success(check));
  await Promise.all([runner, poller]);
  expect(appAtomRegistry.get(mtalkAppChecksAtom).get(target.environmentId)).toEqual({
    status: "success",
    value: check,
  });
  const aborted =
    Promise.withResolvers<ReturnType<typeof AsyncResult.success<MtalkUpdateCheckResult>>>();
  mocks.command.mockReturnValue(aborted.promise);
  const controller = new AbortController();
  const result = checkMtalkAppUpdate(target.environmentId, controller.signal);
  controller.abort();
  aborted.resolve(
    AsyncResult.success({ ...check, current: { ...check.current, releaseTag: "wrong" } }),
  );
  await result;
  expect(appAtomRegistry.get(mtalkAppChecksAtom).get(target.environmentId)).toEqual({
    status: "success",
    value: check,
  });
  mtalkAppUpdatePoller.setConnected([]);
});

it("recovery retries the previous tag, then shows the landing before clearing it", async () => {
  const h = setup();
  using _window = localStorage(h.storage);
  using _time = timers();
  mtalkAppUpdateStorage().save({ target, previousTag: "old", savedAt: 0, failures: [] });
  mocks.command
    .mockResolvedValueOnce(
      AsyncResult.success({ ...check, current: { ...check.current, releaseTag: "old" } }),
    )
    .mockResolvedValue(AsyncResult.success(check));
  using _subscribe = vi
    .spyOn(mtalkAppUpdateDependencies, "subscribe")
    .mockImplementation((_id, listener) => {
      listener(true);
      return () => {};
    });
  using _nudge = vi.spyOn(mtalkAppUpdateDependencies, "nudgeReconnect").mockReturnValue(() => {});
  using toast = vi.spyOn(toastManager, "add");
  startMtalkAppUpdateLaunchNotice();
  await vi.advanceTimersByTimeAsync(0);
  expect(toast).not.toHaveBeenCalled();
  expect(acquireMtalkAppUpdate("settings")).toBeNull();
  await vi.advanceTimersByTimeAsync(APP_CHECK_RETRY_MS);
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "success",
      description: expect.objectContaining({
        props: expect.objectContaining({ children: "This Mac updated to new" }),
      }),
    }),
  );
  expect(h.values.has(MTALK_APP_UPDATE_RESULT_KEY)).toBe(false);
  const release = acquireMtalkAppUpdate("settings");
  expect(release).not.toBeNull();
  release?.();
});
