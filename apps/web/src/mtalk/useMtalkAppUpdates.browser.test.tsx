import { useState } from "react";
import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  type MtalkUpdateCheckResult,
  type AuthSessionState,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useUpdateEverything } from "~/components/sidebar/useUpdateEverything";
import {
  readUpdateEverythingRun,
  setUpdateEverythingRun,
} from "~/components/sidebar/updateEverythingRun";
import { toastManager } from "~/components/ui/toast";
import { mtalkRemoteEnvironment } from "./remoteState";
import { MtalkAppUpdateSection } from "./MtalkAppUpdateSection";
import { useMtalkAppUpdates } from "./useMtalkAppUpdates";
import {
  mtalkAppChecksAtom,
  mtalkAppUpdateDependencies,
  mtalkAppUpdatePoller,
  acquireMtalkAppUpdate,
  MTALK_APP_UPDATE_RESULT_KEY,
} from "./appUpdateRuntime";

const mocks = vi.hoisted(() => ({
  command: vi.fn(),
  providers: vi.fn(),
  providerMachines: [] as Array<{
    environmentId: EnvironmentId;
    label: string;
    candidates: ReadonlyArray<{ driver: string }>;
  }>,
  setSessions: (_states: ReadonlyArray<AsyncResult.AsyncResult<AuthSessionState, unknown>>) => {},
  environments: [] as Array<{
    environmentId: EnvironmentId;
    label: string;
    connection: { phase: "connected" };
    entry: { enabled: boolean; target: { _tag: "RelayConnectionTarget" } };
    serverConfig: {
      environment: {
        platform: { os: string; arch: string };
        serverVersion: string;
        capabilities: Record<string, boolean | string>;
      };
      settings: { continueThreadsAfterServerUpdate: boolean };
    };
  }>,
}));
vi.mock("~/state/environments", () => ({
  useEnvironments: () => ({ environments: mocks.environments }),
}));
vi.mock("~/state/session", async (original) => {
  const real = await original<typeof import("~/state/session")>();
  const { Atom } = await import("effect/reactivity");
  const { appAtomRegistry } = await import("~/rpc/atomRegistry");
  const states = Atom.make<ReadonlyArray<AsyncResult.AsyncResult<AuthSessionState, unknown>>>(
    [],
  ).pipe(Atom.keepAlive);
  mocks.setSessions = (value) => appAtomRegistry.set(states, value);
  return { ...real, environmentSessionStatesAtom: () => states };
});
vi.mock("~/state/primaryEnvironment", async () => {
  const { Atom } = await import("effect/reactivity");
  return { localEnvironmentIdAtom: Atom.make(EnvironmentId.make("fast")) };
});
vi.mock("@t3tools/client-runtime/state/runtime", async (original) => ({
  ...(await original<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand: mocks.command,
}));
vi.mock("~/components/ProviderUpdatesAction", () => ({
  useProviderUpdates: () => ({ machines: mocks.providerMachines, updateAll: mocks.providers }),
}));
vi.mock("~/components/ServerUpdateAction", () => ({
  canUpdateServer: () => true,
  useServerUpdate: () => vi.fn(),
}));
vi.mock("~/state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const states = Atom.make(() => mocks.environments.map(() => ({ status: "idle" })));
  return {
    environmentUpdateStatesAtom: () => states,
    serverEnvironment: { stageServerUpdate: {} },
  };
});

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
  latestTag: "new",
  latestTitle: null,
  latestPublishedAt: null,
  latestNotes: null,
  releaseUrl: null,
  assetUrl: null,
  checksumsUrl: null,
  updateAvailable: true,
  checkedAt: "2026-12-10T00:00:00Z",
};
const landed = {
  ...check,
  current: { ...check.current, releaseTag: "new" },
  updateAvailable: false,
};
function session(scopes: NonNullable<AuthSessionState["scopes"]>) {
  return AsyncResult.success<AuthSessionState>({
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "session",
    },
    scopes,
  });
}
function setup(ids = ["fast", "slow"]) {
  mocks.command.mockReset().mockResolvedValue(AsyncResult.success(check));
  mocks.providers.mockReset().mockResolvedValue([]);
  mocks.providerMachines = [];
  setUpdateEverythingRun(() => null);
  window.localStorage.removeItem(MTALK_APP_UPDATE_RESULT_KEY);
  mocks.environments = ids.map((id) => ({
    environmentId: EnvironmentId.make(id),
    label: id,
    connection: { phase: "connected" },
    entry: { enabled: true, target: { _tag: "RelayConnectionTarget" } },
    serverConfig: {
      environment: {
        platform: { os: id === "linux" ? "linux" : "darwin", arch: "arm64" },
        serverVersion: "0.0.0",
        capabilities: {},
      },
      settings: { continueThreadsAfterServerUpdate: false },
    },
  }));
  mocks.setSessions(ids.map(() => session(["access:write"])));
  appAtomRegistry.set(mtalkAppChecksAtom, new Map());
}
function Consumer({
  name,
  enabled = true,
  newest = false,
}: {
  readonly name: string;
  readonly enabled?: boolean;
  readonly newest?: boolean;
}) {
  const updates = useMtalkAppUpdates(enabled, newest);
  return (
    <div aria-label={name}>
      {JSON.stringify({
        targets: updates.targets.map((target) => target.label),
        skipped: updates.skipped.map(({ label, reason }) => [label, reason]),
      })}
    </div>
  );
}
function Fleet({ switchTrack = false }: { readonly switchTrack?: boolean }) {
  const [failure, setFailure] = useState("");
  const updates = useUpdateEverything(
    null,
    switchTrack
      ? { channel: "nightly", version: "0.1.0-nightly.1", databaseMigration: undefined }
      : undefined,
  );
  return (
    <>
      <div aria-label="plan">
        {JSON.stringify({ rows: updates.rows, restarts: updates.restarts })}
      </div>
      <button
        onClick={() => void updates.run({}).catch((error: unknown) => setFailure(String(error)))}
      >
        Run fleet
      </button>
      <output aria-label="run failure">{failure}</output>
    </>
  );
}
function Wrapper({ children }: { readonly children: import("react").ReactNode }) {
  return <RegistryContext value={appAtomRegistry}>{children}</RegistryContext>;
}

it("two mounted consumers share checks and retain a slow Mac after the fast result rerenders them", async () => {
  setup();
  const slow = Promise.withResolvers<AsyncResult.AsyncResult<MtalkUpdateCheckResult>>();
  mocks.command.mockImplementation((_registry, _command, input) =>
    input.environmentId === "slow" ? slow.promise : Promise.resolve(AsyncResult.success(check)),
  );
  await using screen = await render(
    <Wrapper>
      <Consumer name="first" />
      <Consumer name="second" />
    </Wrapper>,
  );
  await act(() => {
    void mtalkAppUpdatePoller.refresh();
  });
  await vi.waitFor(() =>
    expect(
      JSON.parse(screen.container.querySelector('[aria-label="first"]')!.textContent!),
    ).toEqual({ targets: ["fast"], skipped: [] }),
  );
  expect(mocks.command).toHaveBeenCalledTimes(2);
  await act(() => slow.resolve(AsyncResult.success(check)));
  await vi.waitFor(() =>
    expect(
      JSON.parse(screen.container.querySelector('[aria-label="second"]')!.textContent!),
    ).toEqual({ targets: ["slow", "fast"], skipped: [] }),
  );
  expect(mocks.command).toHaveBeenCalledTimes(2);
});

it("maps denied and loading session states without offering either Mac, and excludes non-Macs from checks and planning", async () => {
  setup(["fast", "denied", "loading", "linux"]);
  mocks.setSessions([
    session(["access:write"]),
    session(["orchestration:read"]),
    AsyncResult.initial(),
    session(["access:write"]),
  ]);
  appAtomRegistry.set(
    mtalkAppChecksAtom,
    new Map(
      mocks.environments.map(({ environmentId }) => [
        environmentId,
        { status: "success" as const, value: check },
      ]),
    ),
  );
  await using screen = await render(
    <Wrapper>
      <Consumer name="plan" />
    </Wrapper>,
  );
  await vi.waitFor(() =>
    expect(JSON.parse(screen.container.querySelector('[aria-label="plan"]')!.textContent!)).toEqual(
      { targets: ["fast"], skipped: [["denied", "no permission"]] },
    ),
  );
  await act(() => mtalkAppUpdatePoller.refresh());
  expect(mocks.command.mock.calls.map(([, , input]) => input.environmentId)).toEqual([
    "fast",
    "denied",
    "loading",
  ]);
});

it("does not poll in a track-switch dialog and rechecks when lookUpNewest becomes true", async () => {
  setup(["fast"]);
  using retain = vi.spyOn(mtalkAppUpdatePoller, "retain");
  using refresh = vi.spyOn(mtalkAppUpdatePoller, "refresh");
  await using screen = await render(
    <Wrapper>
      <Fleet switchTrack />
    </Wrapper>,
  );
  expect(retain).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
  await screen.rerender(
    <Wrapper>
      <Consumer name="plan" />
    </Wrapper>,
  );
  expect(retain).toHaveBeenCalledOnce();
  expect(refresh).not.toHaveBeenCalled();
  await screen.rerender(
    <Wrapper>
      <Consumer name="plan" newest />
    </Wrapper>,
  );
  expect(refresh).toHaveBeenCalledOnce();
});

it("Settings disables its update during a fleet run and refuses a lock acquired just before its click", async () => {
  setup(["fast"]);
  await using screen = await render(
    <Wrapper>
      <MtalkAppUpdateSection />
    </Wrapper>,
  );
  await expect.element(screen.getByRole("button", { name: "Update to new" })).toBeEnabled();
  await act(() =>
    setUpdateEverythingRun(() => ({
      localVersion: null,
      phase: "providers",
      restartAt: null,
      machines: [],
    })),
  );
  await expect.element(screen.getByRole("button", { name: "Update to new" })).toBeDisabled();
  await act(() => setUpdateEverythingRun(() => null));
  const releaseBusy = await act(() => acquireMtalkAppUpdate("everything"));
  try {
    await expect.element(screen.getByRole("button", { name: "Update to new" })).toBeDisabled();
  } finally {
    await act(() => releaseBusy?.());
  }
  await expect.element(screen.getByRole("button", { name: "Update to new" })).toBeEnabled();
  const button = screen.container.querySelector("button")!;
  let release: (() => void) | null = null;
  using toast = vi.spyOn(toastManager, "add");
  try {
    await act(() => {
      release = acquireMtalkAppUpdate("everything");
      button.click();
    });
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "An update is already running in this window" }),
    );
    expect(
      mocks.command.mock.calls.filter(
        ([, command]) => command === mtalkRemoteEnvironment.updateApply,
      ),
    ).toHaveLength(0);
  } finally {
    (release as (() => void) | null)?.();
  }
});

it("Settings saves at started, waits for a verified landing, refreshes the displayed check, then releases its lock", async () => {
  setup(["fast"]);
  const applying =
    Promise.withResolvers<AsyncResult.AsyncResult<{ started: boolean; message: string }>>();
  mocks.command.mockImplementation((_registry, command) =>
    command === mtalkRemoteEnvironment.updateApply
      ? applying.promise
      : Promise.resolve(AsyncResult.success(check)),
  );
  let connect = (_connected: boolean) => {};
  using _subscribe = vi
    .spyOn(mtalkAppUpdateDependencies, "subscribe")
    .mockImplementation((_id, listener) => {
      connect = listener;
      listener(true);
      return () => {};
    });
  using _nudge = vi.spyOn(mtalkAppUpdateDependencies, "nudgeReconnect").mockReturnValue(() => {});
  using toast = vi.spyOn(toastManager, "add");
  await using screen = await render(
    <Wrapper>
      <MtalkAppUpdateSection />
    </Wrapper>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Update to new" }));
  expect(window.localStorage.getItem(MTALK_APP_UPDATE_RESULT_KEY)).toBeNull();
  await act(() => applying.resolve(AsyncResult.success({ started: true, message: "restarting" })));
  expect(JSON.parse(window.localStorage.getItem(MTALK_APP_UPDATE_RESULT_KEY)!)).toMatchObject({
    previousTag: "old",
  });
  expect(acquireMtalkAppUpdate("everything")).toBeNull();
  mocks.command.mockResolvedValue(AsyncResult.success(landed));
  await act(() => {
    connect(false);
    connect(true);
  });
  await expect.element(screen.getByText("Up to date", { exact: true })).toBeVisible();
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "success",
      description: expect.objectContaining({
        props: expect.objectContaining({ children: "This Mac updated to new" }),
      }),
    }),
  );
  expect(window.localStorage.getItem(MTALK_APP_UPDATE_RESULT_KEY)).toBeNull();
  const release = acquireMtalkAppUpdate("everything");
  expect(release).not.toBeNull();
  release?.();
});

it("the real fleet hook removes app targets from serverSkipped, reports refusal, and releases after a verified run", async () => {
  setup(["fast"]);
  appAtomRegistry.set(
    mtalkAppChecksAtom,
    new Map([[EnvironmentId.make("fast"), { status: "success", value: check }]]),
  );
  mocks.command.mockImplementation((_registry, command) =>
    Promise.resolve(
      AsyncResult.success(
        command === mtalkRemoteEnvironment.updateApply
          ? { started: true, message: "restarting" }
          : check,
      ),
    ),
  );
  let connect = (_connected: boolean) => {};
  using subscription = vi
    .spyOn(mtalkAppUpdateDependencies, "subscribe")
    .mockImplementation((_id, listener) => {
      connect = listener;
      listener(true);
      return () => {};
    });
  using _nudge = vi.spyOn(mtalkAppUpdateDependencies, "nudgeReconnect").mockReturnValue(() => {});
  using toast = vi.spyOn(toastManager, "add");
  await using screen = await render(
    <Wrapper>
      <Fleet />
    </Wrapper>,
  );
  await vi.waitFor(() =>
    expect(
      JSON.parse(screen.container.querySelector('[aria-label="plan"]')!.textContent!).rows,
    ).toEqual([expect.objectContaining({ appTag: "new", skipped: null })]),
  );
  const releaseSettings = acquireMtalkAppUpdate("settings");
  await userEvent.click(screen.getByRole("button", { name: "Run fleet" }));
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "An update is already running in this window" }),
  );
  expect(mocks.providers).not.toHaveBeenCalled();
  releaseSettings?.();
  await userEvent.click(screen.getByRole("button", { name: "Run fleet" }));
  expect(subscription).toHaveBeenCalledOnce();
  expect(acquireMtalkAppUpdate("settings")).toBeNull();
  mocks.command.mockResolvedValue(AsyncResult.success(landed));
  await act(() => {
    connect(false);
    connect(true);
  });
  expect(readUpdateEverythingRun()).toBeNull();
  const release = acquireMtalkAppUpdate("settings");
  expect(release).not.toBeNull();
  release?.();
});

it("preserves upstream server restarts alongside app restarts", async () => {
  setup(["fast", "linux"]);
  mocks.environments[1]!.serverConfig.environment.capabilities.serverSelfUpdate = "boot-service";
  appAtomRegistry.set(
    mtalkAppChecksAtom,
    new Map([[EnvironmentId.make("fast"), { status: "success", value: check }]]),
  );
  await using screen = await render(
    <Wrapper>
      <Fleet />
    </Wrapper>,
  );
  await vi.waitFor(() =>
    expect(
      JSON.parse(screen.container.querySelector('[aria-label="plan"]')!.textContent!).restarts,
    ).toEqual([
      { environmentId: "linux", continuesThreads: false },
      { environmentId: "fast", continuesThreads: false },
    ]),
  );
});

it("shows every provider failure once at the end, including the Mac's successful landing", async () => {
  setup(["fast"]);
  appAtomRegistry.set(
    mtalkAppChecksAtom,
    new Map([[EnvironmentId.make("fast"), { status: "success", value: check }]]),
  );
  mocks.providers.mockResolvedValue(
    ["codex", "claudeCode"].map((driver) => ({
      environmentId: EnvironmentId.make("fast"),
      machineLabel: "fast",
      driver,
      instanceId: driver,
      result: AsyncResult.failure(Cause.fail(new Error(`${driver} failed`))),
    })),
  );
  mocks.command.mockImplementation((_registry, command) =>
    Promise.resolve(
      AsyncResult.success(
        command === mtalkRemoteEnvironment.updateApply
          ? { started: true, message: "restarting" }
          : check,
      ),
    ),
  );
  let connect = (_connected: boolean) => {};
  using _subscribe = vi
    .spyOn(mtalkAppUpdateDependencies, "subscribe")
    .mockImplementation((_id, listener) => {
      connect = listener;
      listener(true);
      return () => {};
    });
  using _nudge = vi.spyOn(mtalkAppUpdateDependencies, "nudgeReconnect").mockReturnValue(() => {});
  using toast = vi.spyOn(toastManager, "add");
  await using screen = await render(
    <Wrapper>
      <Fleet />
    </Wrapper>,
  );
  try {
    await userEvent.click(screen.getByRole("button", { name: "Run fleet" }));
    expect(toast).not.toHaveBeenCalled();
    mocks.command.mockResolvedValue(AsyncResult.success(landed));
    await act(() => {
      connect(false);
      connect(true);
    });
    expect(toast).toHaveBeenCalledOnce();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        description: expect.objectContaining({
          props: expect.objectContaining({
            children: expect.stringMatching(
              /codex failed.*\n.*claudeCode failed.*\nfast updated to new/,
            ),
          }),
        }),
      }),
    );
    expect(window.localStorage.getItem(MTALK_APP_UPDATE_RESULT_KEY)).toBeNull();
  } finally {
    setUpdateEverythingRun(() => null);
  }
});

it("the real fleet hook releases its updater lock when provider work rejects", async () => {
  setup(["fast"]);
  appAtomRegistry.set(
    mtalkAppChecksAtom,
    new Map([[EnvironmentId.make("fast"), { status: "success", value: check }]]),
  );
  mocks.providers.mockRejectedValue(new Error("providers failed"));
  await using screen = await render(
    <Wrapper>
      <Fleet />
    </Wrapper>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Run fleet" }));
  await expect
    .element(screen.getByLabelText("run failure"))
    .toHaveTextContent("Error: providers failed");
  const release = acquireMtalkAppUpdate("settings");
  expect(release).not.toBeNull();
  release?.();
});

it.each(["failed", "refused"])(
  "Settings shows the real %s apply reason and releases its lock",
  async (kind) => {
    setup(["fast"]);
    mocks.command.mockImplementation((_registry, command) =>
      Promise.resolve(
        command !== mtalkRemoteEnvironment.updateApply
          ? AsyncResult.success(check)
          : kind === "failed"
            ? AsyncResult.failure(Cause.fail(new Error("checksum mismatch")))
            : AsyncResult.success({ started: false, message: "checksum mismatch" }),
      ),
    );
    using toast = vi.spyOn(toastManager, "add");
    await using screen = await render(
      <Wrapper>
        <MtalkAppUpdateSection />
      </Wrapper>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Update to new" }));
    await expect.element(screen.getByRole("button", { name: "Update to new" })).toBeEnabled();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        description: expect.objectContaining({
          props: expect.objectContaining({ children: "This Mac: checksum mismatch" }),
        }),
      }),
    );
    expect(window.localStorage.getItem(MTALK_APP_UPDATE_RESULT_KEY)).toBeNull();
    const release = acquireMtalkAppUpdate("everything");
    expect(release).not.toBeNull();
    release?.();
  },
);

it("the real provider-only hook reports the held Settings lock and can run after its release", async () => {
  setup(["fast"]);
  mocks.providerMachines = [
    { environmentId: EnvironmentId.make("fast"), label: "fast", candidates: [{ driver: "codex" }] },
  ];
  appAtomRegistry.set(
    mtalkAppChecksAtom,
    new Map([[EnvironmentId.make("fast"), { status: "success", value: landed }]]),
  );
  using toast = vi.spyOn(toastManager, "add");
  await using screen = await render(
    <Wrapper>
      <Fleet />
    </Wrapper>,
  );
  const releaseSettings = acquireMtalkAppUpdate("settings");
  try {
    await userEvent.click(screen.getByRole("button", { name: "Run fleet" }));
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "An update is already running in this window" }),
    );
    expect(mocks.providers).not.toHaveBeenCalled();
  } finally {
    releaseSettings?.();
  }
  await userEvent.click(screen.getByRole("button", { name: "Run fleet" }));
  expect(mocks.providers).toHaveBeenCalledOnce();
  expect(readUpdateEverythingRun()).toBeNull();
});
