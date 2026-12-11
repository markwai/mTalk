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
import { MtalkFleetLogToggle } from "./MtalkUpdateLogPanel";
import { useMtalkAppUpdates } from "./useMtalkAppUpdates";
import {
  mtalkAppChecksAtom,
  mtalkAppUpdateDependencies,
  mtalkAppUpdatePoller,
  isMtalkAppUpdateBusy,
  updateMtalkAppFromSettings,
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
vi.mock("~/state/environments", async (original) => ({
  ...(await original<typeof import("~/state/environments")>()),
  usePrimaryEnvironmentId: () => EnvironmentId.make("fast"),
  usePrimaryEnvironment: () => null,
  useEnvironments: () => ({ environments: mocks.environments }),
}));
vi.mock("~/state/session", async (original) => {
  const real = await original<typeof import("~/state/session")>();
  const { Atom } = await import("effect/reactivity");
  const { appAtomRegistry } = await import("~/rpc/atomRegistry");
  const { useAtomValue } = await import("@effect/atom-react");
  const states = Atom.make<ReadonlyArray<AsyncResult.AsyncResult<AuthSessionState, unknown>>>(
    [],
  ).pipe(Atom.keepAlive);
  mocks.setSessions = (value) => appAtomRegistry.set(states, value);
  return {
    ...real,
    environmentSessionStatesAtom: () => states,
    useEnvironmentScope: (environmentId: EnvironmentId | null, scope: string) => {
      const list = useAtomValue(states);
      const index = mocks.environments.findIndex((env) => env.environmentId === environmentId);
      const state = index >= 0 ? list[index] : undefined;
      return state ? real.sessionHasScope(state, scope as never) : false;
    },
  };
});
vi.mock("~/state/primaryEnvironment", async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original<typeof import("~/state/primaryEnvironment")>()),
    localEnvironmentIdAtom: Atom.make(EnvironmentId.make("fast")),
  };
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
vi.mock("~/state/server", async (original) => {
  const { Atom } = await import("effect/reactivity");
  const states = Atom.make(() => mocks.environments.map(() => ({ status: "idle" })));
  return {
    ...(await original<typeof import("~/state/server")>()),
    environmentUpdateStatesAtom: () => states,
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
        {JSON.stringify({
          rows: updates.rows,
          restarts: updates.restarts,
          hasUpdates: updates.hasUpdates,
          summary: updates.summary,
        })}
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
  const scheduled: Array<{ callback: () => void; delay: number }> = [];
  using _schedule = vi
    .spyOn(mtalkAppUpdateDependencies.clock, "schedule")
    .mockImplementation((callback, delay) => {
      const timer = { callback, delay };
      scheduled.push(timer);
      return () => {
        const index = scheduled.indexOf(timer);
        if (index !== -1) scheduled.splice(index, 1);
      };
    });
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
  expect(scheduled.map(({ delay }) => delay)).toEqual([4_000, 30 * 60_000]);
  await act(() => scheduled.find(({ delay }) => delay === 4_000)!.callback());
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
      <Consumer name="mac-plan" />
      <Fleet />
    </Wrapper>,
  );
  await vi.waitFor(() =>
    expect(
      JSON.parse(screen.container.querySelector('[aria-label="mac-plan"]')!.textContent!),
    ).toEqual({ targets: ["fast"], skipped: [["denied", "no permission"]] }),
  );
  const macRows = () =>
    JSON.parse(screen.container.querySelector('[aria-label="plan"]')!.textContent!).rows.filter(
      (row: { environmentId: string }) => row.environmentId !== "linux",
    );
  expect(macRows()).toEqual([
    expect.objectContaining({ label: "fast", appTag: "new" }),
    expect.objectContaining({ label: "denied", skipped: "no permission" }),
  ]);
  await act(() => appAtomRegistry.set(mtalkAppChecksAtom, new Map()));
  expect(macRows()).toEqual([]);
  await act(() => mtalkAppUpdatePoller.refresh());
  expect(mocks.command.mock.calls.map(([, , input]) => input.environmentId)).toEqual([
    "fast",
    "denied",
    "loading",
  ]);
  mocks.command.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("check failed"))));
  await act(() => mtalkAppUpdatePoller.refresh());
  expect(
    macRows().map((row: { label: string; skipped: string }) => [row.label, row.skipped]),
  ).toEqual([
    ["fast", "could not check for updates"],
    ["denied", "could not check for updates"],
    ["loading", "could not check for updates"],
  ]);
});

it("does not poll in a track-switch dialog and rechecks when lookUpNewest becomes true", async () => {
  setup(["fast"]);
  appAtomRegistry.set(
    mtalkAppChecksAtom,
    new Map([[EnvironmentId.make("fast"), { status: "success", value: check }]]),
  );
  using retain = vi.spyOn(mtalkAppUpdatePoller, "retain");
  using refresh = vi.spyOn(mtalkAppUpdatePoller, "refresh");
  await using screen = await render(
    <Wrapper>
      <Fleet switchTrack />
    </Wrapper>,
  );
  expect(
    JSON.parse(screen.container.querySelector('[aria-label="plan"]')!.textContent!).rows.some(
      (row: { appTag?: string }) => row.appTag !== undefined,
    ),
  ).toBe(false);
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

const settingsTarget = {
  environmentId: EnvironmentId.make("fast"),
  label: "This Mac",
  local: true,
  tag: "new",
};
function runMachine(result: "failed" | null = null) {
  return {
    environmentId: settingsTarget.environmentId,
    label: "fast",
    updatesProviders: false,
    appTag: "new",
    server: null,
    handedOffVersion: null,
    startedAt: 0,
    result,
    failure: result ? "earlier failure" : null,
    providerFailure: null,
  };
}

it("Settings disables while any machine is unsettled, refuses a race, and enables with failed rows displayed", async () => {
  setup(["fast"]);
  using toast = vi.spyOn(toastManager, "add");
  await using screen = await render(
    <Wrapper>
      <MtalkAppUpdateSection />
    </Wrapper>,
  );
  await expect.element(screen.getByRole("button", { name: "Update to new" })).toBeEnabled();
  const button = screen.container.querySelector("button")!;
  await act(() => {
    setUpdateEverythingRun(() => ({
      localVersion: null,
      phase: "servers",
      restartAt: null,
      machines: [runMachine()],
    }));
    button.click();
  });
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "An update is already running in this window" }),
  );
  await expect.element(screen.getByRole("button", { name: "Update to new" })).toBeDisabled();
  expect(
    mocks.command.mock.calls.filter(
      ([, command]) => command === mtalkRemoteEnvironment.updateApply,
    ),
  ).toHaveLength(0);
  await act(() =>
    setUpdateEverythingRun((run) => run && { ...run, machines: [runMachine("failed")] }),
  );
  await expect.element(screen.getByRole("button", { name: "Update to new" })).toBeEnabled();
  mocks.command.mockResolvedValue(
    AsyncResult.success({ started: false, message: "checksum mismatch" }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Update to new" }));
  expect(
    mocks.command.mock.calls.filter(
      ([, command]) => command === mtalkRemoteEnvironment.updateApply,
    ),
  ).toHaveLength(1);
  expect(isMtalkAppUpdateBusy()).toBe(false);
  setUpdateEverythingRun(() => null);
});

it("Settings uses the runner's verified result, makes no extra check, and refuses fleet starts until done", async () => {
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
      <Fleet />
    </Wrapper>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Update to new" }));
  expect(isMtalkAppUpdateBusy()).toBe(true);
  await userEvent.click(screen.getByRole("button", { name: "Run fleet" }));
  expect(mocks.providers).not.toHaveBeenCalled();
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "An update is already running in this window" }),
  );
  await act(() => applying.resolve(AsyncResult.success({ started: true, message: "restarting" })));
  mocks.command.mockResolvedValue(AsyncResult.success(landed));
  const checksBefore = mocks.command.mock.calls.filter(
    ([, command]) => command === mtalkRemoteEnvironment.updateCheck,
  ).length;
  await act(() => {
    connect(false);
    connect(true);
  });
  await expect.element(screen.getByText("Up to date", { exact: true })).toBeVisible();
  expect(
    mocks.command.mock.calls.filter(
      ([, command]) => command === mtalkRemoteEnvironment.updateCheck,
    ),
  ).toHaveLength(checksBefore + 1);
  expect(toast).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: "success",
      description: expect.objectContaining({
        props: expect.objectContaining({ children: "This Mac updated to new" }),
      }),
    }),
  );
  expect(isMtalkAppUpdateBusy()).toBe(false);
});

it("the fleet sets waiting, downloading and restarting stages through the real runner and suppresses upstream server rows", async () => {
  using now = vi.spyOn(mtalkAppUpdateDependencies.clock, "now").mockReturnValue(100);
  const providersDone = Promise.withResolvers<[]>();
  setup(["fast", "remote", "linux"]);
  mocks.providers.mockReturnValue(providersDone.promise);
  mocks.environments[2]!.serverConfig.environment.capabilities.serverSelfUpdate = "boot-service";
  appAtomRegistry.set(
    mtalkAppChecksAtom,
    new Map(
      mocks.environments
        .slice(0, 2)
        .map(({ environmentId }) => [environmentId, { status: "success", value: check }]),
    ),
  );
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
      <Fleet />
      <MtalkAppUpdateSection />
    </Wrapper>,
  );
  const plan = JSON.parse(screen.container.querySelector('[aria-label="plan"]')!.textContent!);
  expect(plan.rows.filter((row: { app: string }) => row.app === "server")).toEqual([]);
  expect(plan.restarts.map((row: { environmentId: string }) => row.environmentId)).toEqual([
    "remote",
    "fast",
  ]);
  const { resolveUpdateRunMachineStatus } =
    await import("~/components/sidebar/updateEverything.logic");
  const stages = () =>
    readUpdateEverythingRun()!.machines.map((machine) => [
      machine.label,
      resolveUpdateRunMachineStatus(machine, readUpdateEverythingRun()!.phase, { status: "idle" }),
    ]);
  await userEvent.click(screen.getByRole("button", { name: "Run fleet" }));
  expect(stages()).toEqual([
    ["remote", "waiting"],
    ["fast", "waiting"],
  ]);
  now.mockReturnValue(200);
  await act(() => providersDone.resolve([]));
  expect(
    readUpdateEverythingRun()!.machines.find((machine) => machine.label === "remote")!.startedAt,
  ).toBe(200);
  expect(stages()).toEqual([
    ["remote", "downloading"],
    ["fast", "waiting"],
  ]);
  await expect.element(screen.getByRole("button", { name: "Update to new" })).toBeDisabled();
  await act(() => applying.resolve(AsyncResult.success({ started: true, message: "restarting" })));
  expect(
    readUpdateEverythingRun()!.machines.find((machine) => machine.label === "remote")!.startedAt,
  ).toBe(200);
  expect(stages()).toEqual([
    ["remote", "restarting"],
    ["fast", "waiting"],
  ]);
  mocks.command.mockResolvedValue(AsyncResult.success(check));
  await act(() => {
    connect(false);
    connect(true);
  });
  expect(stages()).toEqual([
    ["remote", "failed"],
    ["fast", "failed"],
  ]);
  expect(
    mocks.command.mock.calls.filter(
      ([, command]) => command === mtalkRemoteEnvironment.updateApply,
    ),
  ).toHaveLength(1);
  expect(toast).toHaveBeenCalledOnce();
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "error",
      description: expect.objectContaining({
        props: expect.objectContaining({
          children:
            "remote: came back on old instead of new\nfast: not started because earlier updates failed",
        }),
      }),
    }),
  );
  await expect.element(screen.getByRole("button", { name: "Update to new" })).toBeEnabled();
  setUpdateEverythingRun(() => null);
});

it("shows provider failures once and skips this Mac while still reporting successful remote updates", async () => {
  setup(["fast", "remote"]);
  appAtomRegistry.set(
    mtalkAppChecksAtom,
    new Map(
      mocks.environments.map(({ environmentId }) => [
        environmentId,
        { status: "success", value: check },
      ]),
    ),
  );
  mocks.providers.mockResolvedValue(
    ["codex", "claudeCode"].map((driver) => ({
      environmentId: EnvironmentId.make("remote"),
      machineLabel: "remote",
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
            /codex failed.*\n.*claudeCode failed.*\nfast: not started because earlier updates failed\nremote updated to new/,
          ),
        }),
      }),
    }),
  );
  setUpdateEverythingRun(() => null);
});

it("offers the pill and its label for app updates alone", async () => {
  setup(["fast", "remote"]);
  appAtomRegistry.set(
    mtalkAppChecksAtom,
    new Map(
      mocks.environments.map(({ environmentId }) => [
        environmentId,
        { status: "success", value: check },
      ]),
    ),
  );
  await using screen = await render(
    <Wrapper>
      <Fleet />
    </Wrapper>,
  );
  const plan = JSON.parse(screen.getByLabelText("plan").element().textContent ?? "{}");
  expect(plan.hasUpdates).toBe(true);
  expect(plan.summary).toBe("Update everything");
});

it("settles a machine that only has provider updates so the run ends", async () => {
  setup(["fast", "linux"]);
  const linux = EnvironmentId.make("linux");
  appAtomRegistry.set(
    mtalkAppChecksAtom,
    new Map([[EnvironmentId.make("fast"), { status: "success", value: check }]]),
  );
  mocks.providerMachines = [
    { environmentId: linux, label: "linux", candidates: [{ driver: "codex" }] },
  ];
  mocks.providers.mockResolvedValue([
    {
      environmentId: linux,
      machineLabel: "linux",
      driver: "codex",
      instanceId: "codex",
      result: AsyncResult.failure(Cause.fail(new Error("codex failed"))),
    },
  ]);
  using toast = vi.spyOn(toastManager, "add");
  await using screen = await render(
    <Wrapper>
      <Fleet />
    </Wrapper>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Run fleet" }));
  await expect.poll(() => toast.mock.calls.length).toBe(1);
  expect(isMtalkAppUpdateBusy()).toBe(false);
  expect(
    readUpdateEverythingRun()?.machines.find((row) => row.environmentId === linux),
  ).toMatchObject({ result: "failed", failure: expect.stringContaining("codex failed") });
  setUpdateEverythingRun(() => null);
});

it.each(["failed", "refused"])(
  "Settings shows the real %s apply reason and clears its flag",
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
    expect(isMtalkAppUpdateBusy()).toBe(false);
  },
);

it.each([false, true])(
  "refuses a fleet start while Settings is in flight, with app targets %s",
  async (hasApps) => {
    setup(["fast"]);
    mocks.providerMachines = [
      {
        environmentId: EnvironmentId.make("fast"),
        label: "fast",
        candidates: [{ driver: "codex" }],
      },
    ];
    appAtomRegistry.set(
      mtalkAppChecksAtom,
      new Map([
        [EnvironmentId.make("fast"), { status: "success", value: hasApps ? check : landed }],
      ]),
    );
    const applying = Promise.withResolvers<{ started: boolean; message: string }>();
    using _apply = vi.spyOn(mtalkAppUpdateDependencies, "apply").mockReturnValue(applying.promise);
    using toast = vi.spyOn(toastManager, "add");
    await using screen = await render(
      <Wrapper>
        <Fleet />
      </Wrapper>,
    );
    const settings = updateMtalkAppFromSettings(settingsTarget);
    await userEvent.click(screen.getByRole("button", { name: "Run fleet" }));
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "An update is already running in this window" }),
    );
    expect(mocks.providers).not.toHaveBeenCalled();
    applying.resolve({ started: false, message: "cancelled" });
    await settings;
    expect(isMtalkAppUpdateBusy()).toBe(false);
  },
);

it("loads and renders a remote Mac's update log when diagnostics scope is granted and hides it when denied", async () => {
  setup(["remote"]);
  mocks.setSessions([session(["access:write", "diagnostics:read"])]);
  mocks.command.mockResolvedValue(
    AsyncResult.success({
      current: check.current,
      logPath: "~/.mtalk/userdata/logs/mtalk-update.log",
      exists: true,
      truncated: false,
      content: "[2026-12-10 12:00:00] ==> mTalk relaunched (pid 78372).",
      updatedAt: "2026-12-10T20:00:00.000Z",
    }),
  );
  await using screen = await render(
    <Wrapper>
      <MtalkFleetLogToggle environmentId={EnvironmentId.make("remote")} connected={true} />
    </Wrapper>,
  );
  await userEvent.click(screen.getByRole("button", { name: "View log" }));
  await expect
    .element(screen.getByText("[2026-12-10 12:00:00] ==> mTalk relaunched (pid 78372)."))
    .toBeVisible();
  expect(mocks.command).toHaveBeenCalledWith(
    appAtomRegistry,
    mtalkRemoteEnvironment.updateLog,
    { environmentId: EnvironmentId.make("remote"), input: {} },
    expect.objectContaining({ reportFailure: false }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Hide log" }));
  await expect.element(screen.getByRole("button", { name: "View log" })).toBeVisible();

  mocks.setSessions([session(["access:write"])]);
  await expect.element(screen.getByRole("button", { name: "View log" })).not.toBeInTheDocument();
});
