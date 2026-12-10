import { EnvironmentId, MtalkRemoteError, type MtalkUpdateCheckResult } from "@t3tools/contracts";
import {
  AVAILABLE_CONNECTION_STATE,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { setUpdateEverythingRun } from "~/components/sidebar/updateEverythingRun";
import { toastManager } from "~/components/ui/toast";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  mtalkAppChecksAtom,
  mtalkAppUpdateDependencies,
  checkMtalkAppUpdate,
  isMtalkAppUpdateBusy,
  updateMtalkAppFromSettings,
} from "./appUpdateRuntime";
import {
  APP_APPLY_TIMEOUT_MS,
  APP_LANDING_TIMEOUT_MS,
  applyAndWaitForMtalkUpdate,
} from "./appUpdate.logic";

const mocks = vi.hoisted(() => ({ command: vi.fn() }));
vi.mock("@t3tools/client-runtime/state/runtime", async (original) => ({
  ...(await original<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand: mocks.command,
}));
vi.mock("~/connection/catalog", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const { AVAILABLE_CONNECTION_STATE } = await import("@t3tools/client-runtime/connection");
  const state = Atom.make(AsyncResult.success(AVAILABLE_CONNECTION_STATE)).pipe(Atom.keepAlive);
  return { environmentCatalog: { stateAtom: () => state } };
});
import { environmentCatalog } from "~/connection/catalog";

const target = {
  environmentId: EnvironmentId.make("local-mac"),
  label: "This Mac",
  local: true,
  tag: "new",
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
}
function timers() {
  vi.useFakeTimers({ now: 0 });
  return { [Symbol.dispose]: () => vi.useRealTimers() };
}

it("keeps the typed RPC Failure's server message when apply fails", async () => {
  setup();
  mocks.command.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new MtalkRemoteError({ message: "Server checksum mismatch" }))),
  );
  await expect(
    mtalkAppUpdateDependencies.apply(target, new AbortController().signal),
  ).rejects.toThrow("Server checksum mismatch");
});

it("fails a lost apply reply with an uncertainty message without starting landing", async () => {
  setup();
  using _time = timers();
  mocks.command.mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
  using subscribe = vi.spyOn(mtalkAppUpdateDependencies, "subscribe");
  using nudge = vi.spyOn(mtalkAppUpdateDependencies, "nudgeReconnect");
  expect(await applyAndWaitForMtalkUpdate(target, mtalkAppUpdateDependencies)).toEqual({
    started: false,
    failure: "Contact was lost while This Mac was updating. It may still finish; check that Mac.",
  });
  expect(subscribe).not.toHaveBeenCalled();
  expect(nudge).not.toHaveBeenCalled();
});

it("the real connection adapter emits immediately and only the connected phase counts", () => {
  setup();
  const state = environmentCatalog.stateAtom(target.environmentId);
  // The adapter reads this real AtomRegistry subscription; only the connection source is a fixture.
  const connection = state as Atom.Writable<AsyncResult.AsyncResult<SupervisorConnectionState>>;
  appAtomRegistry.set(connection, AsyncResult.success(AVAILABLE_CONNECTION_STATE));
  const listener = vi.fn();
  const unsubscribe = mtalkAppUpdateDependencies.subscribe(target.environmentId, listener);
  expect(listener.mock.calls).toEqual([[false]]);
  for (const phase of [
    "connecting",
    "connected",
    "backoff",
    "offline",
    "blocked",
    "available",
  ] as const) {
    appAtomRegistry.set(connection, AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, phase }));
  }
  expect(listener.mock.calls).toEqual([
    [false],
    [false],
    [true],
    [false],
    [false],
    [false],
    [false],
  ]);
  unsubscribe();
});

it.each(["apply", "landing"])(
  "Settings clears its simple flag after a bounded %s, without another check",
  async (phase) => {
    setup();
    using _time = timers();
    using toast = vi.spyOn(toastManager, "add");
    using _apply = vi
      .spyOn(mtalkAppUpdateDependencies, "apply")
      .mockImplementation(() =>
        phase === "apply"
          ? new Promise(() => {})
          : Promise.resolve({ started: true, message: "restarting" }),
      );
    using _subscribe = vi
      .spyOn(mtalkAppUpdateDependencies, "subscribe")
      .mockImplementation((_id, listener) => {
        listener(true);
        return () => {};
      });
    using _nudge = vi.spyOn(mtalkAppUpdateDependencies, "nudgeReconnect").mockReturnValue(() => {});
    const result = updateMtalkAppFromSettings(target);
    expect(isMtalkAppUpdateBusy()).toBe(true);
    expect(await updateMtalkAppFromSettings(target)).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(
      phase === "apply" ? APP_APPLY_TIMEOUT_MS : APP_LANDING_TIMEOUT_MS,
    );
    expect((await result)?.failure).toContain(phase === "apply" ? "30 minutes" : "10 minutes");
    expect(isMtalkAppUpdateBusy()).toBe(false);
    expect(mocks.command).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledTimes(2);
  },
);

it("Settings refuses unsettled machines but allows a new apply with failed rows still displayed", async () => {
  setup();
  const machine = {
    environmentId: target.environmentId,
    label: target.label,
    updatesProviders: false,
    server: null,
    handedOffVersion: null,
    startedAt: 0,
    result: null,
    failure: null,
    providerFailure: null,
  };
  setUpdateEverythingRun(() => ({
    localVersion: null,
    phase: "servers",
    restartAt: null,
    machines: [machine],
  }));
  using apply = vi
    .spyOn(mtalkAppUpdateDependencies, "apply")
    .mockResolvedValue({ started: false, message: "checksum mismatch" });
  using _toast = vi.spyOn(toastManager, "add");
  expect(await updateMtalkAppFromSettings(target)).toBeNull();
  expect(apply).not.toHaveBeenCalled();
  setUpdateEverythingRun(
    (run) =>
      run && { ...run, machines: [{ ...machine, result: "failed", failure: "earlier failure" }] },
  );
  expect(await updateMtalkAppFromSettings(target)).toEqual({
    started: false,
    failure: "checksum mismatch",
  });
  expect(apply).toHaveBeenCalledOnce();
  expect(isMtalkAppUpdateBusy()).toBe(false);
  setUpdateEverythingRun(() => null);
});

it("verification makes a fresh request instead of reusing a check from an earlier connection and ignores aborted cache writes", async () => {
  setup();
  const old =
    Promise.withResolvers<ReturnType<typeof AsyncResult.success<MtalkUpdateCheckResult>>>();
  mocks.command.mockReturnValueOnce(old.promise).mockResolvedValueOnce(AsyncResult.success(check));
  const controller = new AbortController();
  const first = checkMtalkAppUpdate(target.environmentId, controller.signal);
  controller.abort();
  const second = checkMtalkAppUpdate(target.environmentId, new AbortController().signal);
  expect(await second).toEqual({ status: "success", value: check });
  old.resolve(AsyncResult.success({ ...check, current: { ...check.current, releaseTag: "old" } }));
  await first;
  expect(mocks.command).toHaveBeenCalledTimes(2);
  expect(appAtomRegistry.get(mtalkAppChecksAtom).get(target.environmentId)).toEqual({
    status: "success",
    value: check,
  });
});

it("Settings clears its flag in finally even if presenting the result throws", async () => {
  setup();
  using _apply = vi
    .spyOn(mtalkAppUpdateDependencies, "apply")
    .mockResolvedValue({ started: false, message: "checksum mismatch" });
  using _toast = vi.spyOn(toastManager, "add").mockImplementation(() => {
    throw new Error("toast failed");
  });
  await expect(updateMtalkAppFromSettings(target)).rejects.toThrow("toast failed");
  expect(isMtalkAppUpdateBusy()).toBe(false);
});
