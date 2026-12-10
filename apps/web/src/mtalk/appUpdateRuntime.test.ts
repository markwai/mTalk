import { EnvironmentId, MtalkRemoteError, type MtalkUpdateCheckResult } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { setUpdateEverythingRun } from "~/components/sidebar/updateEverythingRun";
import { toastManager } from "~/components/ui/toast";
import { acquireMtalkAppUpdate } from "./appUpdateState";
import {
  mtalkAppUpdateDependencies,
  mtalkAppUpdateStorage,
  startMtalkAppUpdateLaunchNotice,
} from "./appUpdateRuntime";
import { MTALK_APP_UPDATE_RESULT_KEY } from "./appUpdateRecovery";

const mocks = vi.hoisted(() => ({ command: vi.fn() }));
vi.mock("@t3tools/client-runtime/state/runtime", async (original) => ({
  ...(await original<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand: mocks.command,
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("excludes Settings and update-everything applies in both directions and while a run remains active", () => {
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

const target = {
  environmentId: EnvironmentId.make("local-mac"),
  label: "This Mac",
  local: true,
  tag: "new",
};

it("keeps the typed RPC Failure's server message when apply fails", async () => {
  mocks.command.mockReset();
  mocks.command.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new MtalkRemoteError({ message: "Server checksum mismatch" }))),
  );
  await expect(
    mtalkAppUpdateDependencies.apply(target, new AbortController().signal),
  ).rejects.toThrow("Server checksum mismatch");
});

it.each(["new", "old"])(
  "restores earlier failures on launch, waits for connection, and reports the returned tag %s",
  async (tag) => {
    vi.useFakeTimers({ now: 0 });
    mocks.command.mockReset();
    const values = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => {
          values.set(key, value);
        },
        removeItem: (key: string) => values.delete(key),
      },
    });
    const check: MtalkUpdateCheckResult = {
      current: {
        releaseTag: tag,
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
      updateAvailable: tag !== "new",
      checkedAt: "2026-12-10T00:00:00Z",
    };
    mocks.command.mockResolvedValue(AsyncResult.success(check));
    let connect: (connected: boolean) => void = () => {};
    using _connection = vi
      .spyOn(mtalkAppUpdateDependencies, "subscribe")
      .mockImplementation((_id, listener) => {
        connect = listener;
        return () => {};
      });
    const stopNudge = vi.fn();
    using _nudge = vi
      .spyOn(mtalkAppUpdateDependencies, "nudgeReconnect")
      .mockReturnValue(stopNudge);
    using toast = vi.spyOn(toastManager, "add");
    mtalkAppUpdateStorage().save({
      savedAt: 0,
      target,
      failures: ["Codex failed", "Claude failed"].map((message) => ({
        environmentId: EnvironmentId.make("remote"),
        label: "Remote",
        message,
      })),
    });
    startMtalkAppUpdateLaunchNotice();
    expect(values.has(MTALK_APP_UPDATE_RESULT_KEY)).toBe(false);
    expect(mocks.command).not.toHaveBeenCalled();
    connect(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.command).toHaveBeenCalledOnce();
    expect(stopNudge).toHaveBeenCalledOnce();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        title: "Some updates failed",
        description: expect.objectContaining({
          props: {
            className: "whitespace-pre-line",
            children:
              tag === "new"
                ? "Remote: Codex failed\nRemote: Claude failed\nThis Mac updated to new"
                : "Remote: Codex failed\nRemote: Claude failed\nThis Mac: came back on old instead of new",
          },
        }),
      }),
    );
  },
);
