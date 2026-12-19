import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  EnvironmentId,
  VELO_APP_PROJECT_ID,
  ProjectId,
  WS_METHODS,
  type VeloConfigChange,
  type VeloPendingChange,
} from "@t3tools/contracts";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { withLegacyVeloClientProtocol } from "../rpc/session.ts";
import {
  createVeloAppEnvironmentAtoms,
  canConfirmVeloPendingChange,
  canUndoVeloConfigChange,
  findVeloAppProject,
  formatVeloConfigFullValue,
  isVeloAppProject,
  isVeloConfigDiffTruncated,
  veloConfigActorKind,
  veloConfigCommandError,
  veloConfigDiffTarget,
  veloConfigChangesInput,
  veloConfigUndoNeedsReview,
  settleVeloConfigAction,
  summarizeVeloConfigValue,
  withoutIdleVeloAppProjects,
} from "./app.ts";

const mac = EnvironmentId.make("mac");
const laptop = EnvironmentId.make("laptop");
const code = ProjectId.make("code");
const project = (environmentId: EnvironmentId, id: ProjectId) => ({ environmentId, id });
const thread = (
  environmentId: EnvironmentId,
  projectId: ProjectId,
  archivedAt: string | null = null,
  deletedAt: string | null = null,
) => ({ environmentId, projectId, archivedAt, deletedAt });
const diff = {
  scope: "serverSettings" as const,
  path: "enableAssistantStreaming",
  before: false,
  after: true,
  beforeExists: true,
  afterExists: true,
};

describe("Your Velo App project visibility", () => {
  const projects = [project(mac, code), project(mac, VELO_APP_PROJECT_ID)];

  it("recognizes the reserved project", () => {
    expect(isVeloAppProject(project(mac, VELO_APP_PROJECT_ID))).toBe(true);
    expect(isVeloAppProject(project(mac, code))).toBe(false);
  });

  it("hides the reserved project while it has no open thread", () => {
    expect(withoutIdleVeloAppProjects(projects, [thread(mac, code)])).toEqual([project(mac, code)]);
    expect(
      withoutIdleVeloAppProjects(projects, [
        thread(mac, VELO_APP_PROJECT_ID, "2026-12-01T00:00:00.000Z"),
      ]),
    ).toEqual([project(mac, code)]);
  });

  it("treats a deleted thread as no thread", () => {
    expect(
      withoutIdleVeloAppProjects(projects, [
        thread(mac, VELO_APP_PROJECT_ID, null, "2026-12-01T00:00:00.000Z"),
      ]),
    ).toEqual([project(mac, code)]);
  });

  it("shows it while an open thread exists on the same machine only", () => {
    expect(withoutIdleVeloAppProjects(projects, [thread(mac, VELO_APP_PROJECT_ID)])).toEqual(
      projects,
    );
    expect(withoutIdleVeloAppProjects(projects, [thread(laptop, VELO_APP_PROJECT_ID)])).toEqual([
      project(mac, code),
    ]);
  });

  it("keeps the input array when there is nothing to hide", () => {
    const plain = [project(mac, code)];
    expect(withoutIdleVeloAppProjects(plain, [])).toBe(plain);
    expect(withoutIdleVeloAppProjects(projects, [thread(mac, VELO_APP_PROJECT_ID)])).toBe(projects);
  });

  it("returns the same list across thread updates that hide the same machines", () => {
    const first = withoutIdleVeloAppProjects(projects, [thread(mac, code)]);
    expect(withoutIdleVeloAppProjects(projects, [thread(mac, code), thread(laptop, code)])).toBe(
      first,
    );
  });

  it("finds the reserved project on one machine", () => {
    expect(findVeloAppProject(projects, mac)).toEqual(project(mac, VELO_APP_PROJECT_ID));
    expect(findVeloAppProject(projects, laptop)).toBeNull();
    expect(findVeloAppProject(projects, null)).toBeNull();
  });
});

describe("Recent changes helpers", () => {
  const change: VeloConfigChange = {
    changeId: "c1",
    diff,
    tier: "tier1",
    actor: "client:abc",
    appliedAt: "2026-12-08T00:00:00.000Z",
    revertedAt: null,
  };

  it("names who made a change", () => {
    expect(veloConfigActorKind("client:abc")).toBe("settings");
    expect(veloConfigActorKind("cli:abc")).toBe("cli");
    expect(veloConfigActorKind("outside-client")).toBe("agent");
    expect(veloConfigActorKind("thread-1")).toBe("thread");
  });

  it("summarizes values and unset sides", () => {
    expect(summarizeVeloConfigValue(true, true)).toBe("true");
    expect(summarizeVeloConfigValue("dark", true)).toBe("dark");
    expect(summarizeVeloConfigValue(undefined, false)).toBeNull();
    const long = summarizeVeloConfigValue("x".repeat(200), true);
    expect(long).toHaveLength(80);
    expect(long?.endsWith("…")).toBe(true);
  });

  it("shows a whole value, pretty-printed, for review", () => {
    const servers = { github: { command: "npx", args: ["-y", "@modelcontextprotocol/server"] } };
    expect(formatVeloConfigFullValue(servers, true)).toBe(JSON.stringify(servers, null, 2));
    expect(formatVeloConfigFullValue("x".repeat(200), true)).toBe("x".repeat(200));
    expect(formatVeloConfigFullValue("[redacted]", true)).toBe("[redacted]");
    expect(formatVeloConfigFullValue(undefined, false)).toBeNull();
    expect(formatVeloConfigFullValue(null, true)).toBe("null");
  });

  it("flags a diff whose summary was cut short", () => {
    expect(isVeloConfigDiffTruncated(diff)).toBe(false);
    expect(isVeloConfigDiffTruncated({ ...diff, after: "x".repeat(81) })).toBe(true);
    expect(
      isVeloConfigDiffTruncated({ ...diff, before: "x".repeat(81), beforeExists: false }),
    ).toBe(false);
  });

  it("reviews Undo for every change above tier 1", () => {
    expect(veloConfigUndoNeedsReview(change)).toBe(false);
    expect(veloConfigUndoNeedsReview({ ...change, tier: "tier2" })).toBe(true);
    expect(veloConfigUndoNeedsReview({ ...change, tier: "tier3" })).toBe(true);
  });

  it("reports command failures, and nothing for success or interruption", () => {
    expect(veloConfigCommandError(AsyncResult.success(null))).toBeNull();
    expect(veloConfigCommandError(AsyncResult.failure(Cause.interrupt()))).toBeNull();
    expect(
      veloConfigCommandError(AsyncResult.failure(Cause.fail({ message: "Config changed." }))),
    ).toBe("Config changed.");
    expect(veloConfigCommandError(AsyncResult.failure(Cause.fail({ code: "storage" })))).toBe("");
  });

  it("formats the changed path", () => {
    expect(veloConfigDiffTarget(diff)).toBe("serverSettings.enableAssistantStreaming");
    expect(veloConfigDiffTarget({ ...diff, scope: "keybindings", path: "" })).toBe("keybindings");
  });

  it("offers Undo only until a change is reverted", () => {
    expect(canUndoVeloConfigChange(change)).toBe(true);
    expect(canUndoVeloConfigChange({ ...change, revertedAt: "2026-12-08T01:00:00.000Z" })).toBe(
      false,
    );
  });

  it("offers Approve only for a pending change that carries its token", () => {
    const pending: VeloPendingChange = {
      pendingId: "p1",
      confirmationToken: "token",
      diff,
      actor: "thread-1",
      expiresAt: "2026-12-08T00:15:00.000Z",
    };
    expect(canConfirmVeloPendingChange(pending)).toBe(true);
    const { confirmationToken: _, ...withoutToken } = pending;
    expect(canConfirmVeloPendingChange(withoutToken)).toBe(false);
  });
});

describe("createVeloAppEnvironmentAtoms", () => {
  const runtime = Atom.runtime(
    Layer.succeed(EnvironmentRegistry, {
      run: (_id: EnvironmentId, effect: Effect.Effect<unknown>) => effect,
    } as unknown as EnvironmentRegistry["Service"]),
  );
  const atoms = createVeloAppEnvironmentAtoms(runtime);

  it("guards Undo and Approve behind every scope a config write can touch", () => {
    const scopes = [
      AuthSettingsWriteScope,
      AuthProvidersManageScope,
      AuthOrchestrationOperateScope,
      AuthAccessWriteScope,
    ];
    expect([...atoms.revert.requiredScopes({ changeId: "c1" })].toSorted()).toEqual(
      scopes.toSorted(),
    );
    expect(
      [...atoms.confirm.requiredScopes({ pendingId: "p1", confirmationToken: "token" })].toSorted(),
    ).toEqual(scopes.toSorted());
    const registry = AtomRegistry.make();
    expect(registry.get(atoms.revert.permissionAtom(mac))).toBe(false);
    registry.dispose();
  });

  it("keys each machine's change list separately", () => {
    expect(atoms.changes({ environmentId: mac, input: {} })).toBe(
      atoms.changes({ environmentId: mac, input: {} }),
    );
    expect(atoms.changes({ environmentId: mac, input: {} })).not.toBe(
      atoms.changes({ environmentId: laptop, input: {} }),
    );
  });
});

describe("settleVeloConfigAction", () => {
  // One change list on screen: its first fetch answers at once, a refetch waits for `answer`.
  const setup = Effect.gen(function* () {
    const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
      Effect.sync(() => registry.dispose()),
    );
    const refetch = Deferred.makeUnsafe<string>();
    let fetches = 0;
    const list = Atom.make(
      Effect.suspend(() => {
        fetches += 1;
        return fetches === 1 ? Effect.succeed("before") : Deferred.await(refetch);
      }),
    );
    let offScreenFetches = 0;
    const offScreen = Atom.make(
      Effect.sync(() => {
        offScreenFetches += 1;
        return "off screen";
      }),
    );
    registry.mount(list);
    yield* AtomRegistry.getResult(registry, list);
    const acted = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(Atom.keepAlive);
    const settle = (exit: Exit.Exit<unknown, unknown>) =>
      Effect.forkChild(
        settleVeloConfigAction({ registry, lists: [list, offScreen], acted, id: "c1", exit }),
        { startImmediately: true },
      );
    return {
      registry,
      list,
      settle,
      acted: () => registry.get(acted),
      fetches: () => fetches,
      offScreenFetches: () => offScreenFetches,
      answer: (value: string) => Deferred.succeed(refetch, value),
    };
  });

  it.effect("waits for the list to refetch before a successful action settles", () =>
    Effect.gen(function* () {
      const screen = yield* setup;
      const fiber = yield* screen.settle(Exit.succeed(null));
      expect(screen.fetches()).toBe(2);
      expect(fiber.pollUnsafe()).toBeUndefined();
      expect(screen.acted().has("c1")).toBe(true);
      yield* screen.answer("after");
      yield* Fiber.join(fiber);
      expect(screen.registry.get(screen.list)).toMatchObject({ value: "after", waiting: false });
      expect(screen.offScreenFetches()).toBe(0);
    }),
  );

  it.effect("settles a failed action at once and refetches in the background", () =>
    Effect.gen(function* () {
      const screen = yield* setup;
      yield* Fiber.join(yield* screen.settle(Exit.fail("socket closed")));
      expect(screen.fetches()).toBe(2);
      expect(screen.registry.get(screen.list).waiting).toBe(true);
      expect(screen.acted().has("c1")).toBe(false);
      yield* screen.answer("after");
    }),
  );

  it.effect("keeps a successful action marked when the refetch times out", () =>
    Effect.gen(function* () {
      const screen = yield* setup;
      const fiber = yield* screen.settle(Exit.succeed(null));
      yield* TestClock.adjust("15 seconds");
      yield* Fiber.join(fiber);
      expect(screen.registry.get(screen.list)).toMatchObject({ value: "before", waiting: true });
      // The list still offers the row: only the mark keeps its button from coming back.
      expect(screen.acted().has("c1")).toBe(true);
    }),
  );

  it("asks for every retained change only once the first 50 are shown", () => {
    expect(veloConfigChangesInput(false)).toEqual({});
    expect(veloConfigChangesInput(true)).toEqual({ limit: 200 });
  });
});

describe("withLegacyVeloClientProtocol", () => {
  it.effect(
    "rewrites velo.* RPCs, error tags, and settings keys against older servers and passes through once veloRpcMethods is advertised",
    () =>
      Effect.gen(function* () {
        const sent: Array<unknown> = [];
        const received: Array<unknown> = [];
        let emitServerMessage: ((msg: unknown) => Effect.Effect<void>) | undefined;
        const fakeProtocol = {
          run: (_clientId: number, handle: (msg: unknown) => Effect.Effect<void>) => {
            emitServerMessage = handle;
            return Effect.void;
          },
          send: (_clientId: number, request: unknown) => {
            sent.push(request);
            return Effect.void;
          },
          supportsAck: true,
          supportsTransferables: false,
          supportsSpanPropagation: false,
        } as unknown as Parameters<typeof withLegacyVeloClientProtocol>[0];

        const wrapped = withLegacyVeloClientProtocol(fakeProtocol);
        const runFiber = yield* Effect.forkChild(
          wrapped.run(0, (msg) => {
            received.push(msg);
            return Effect.void;
          }),
        );
        yield* Fiber.await(runFiber);

        // 1. Old server: velo.* tag is rewritten to mtalk.*, MtalkRemoteError is normalized to VeloRemoteError.
        yield* wrapped.send(0, {
          _tag: "Request",
          id: "1",
          tag: WS_METHODS.veloUpdateCheck,
          payload: {},
          headers: [],
        } as never);
        expect(sent[0]).toMatchObject({ _tag: "Request", id: "1", tag: "mtalk.update.check" });
        yield* emitServerMessage!({
          _tag: "Exit",
          requestId: "1",
          exit: {
            _tag: "Failure",
            cause: [{ _tag: "Fail", error: { _tag: "MtalkRemoteError", message: "offline" } }],
          },
        });
        expect(received[0]).toMatchObject({
          _tag: "Exit",
          requestId: "1",
          exit: {
            _tag: "Failure",
            cause: [{ _tag: "Fail", error: { _tag: "VeloRemoteError", message: "offline" } }],
          },
        });

        // 2. Old server: server.updateSettings patch keys are rewritten to mtalk*, and legacy settings replies are normalized to velo*.
        yield* wrapped.send(0, {
          _tag: "Request",
          id: "2",
          tag: WS_METHODS.serverUpdateSettings,
          payload: { patch: { veloHubRoutingPaused: true } },
          headers: [],
        } as never);
        expect(sent[1]).toMatchObject({
          _tag: "Request",
          id: "2",
          tag: WS_METHODS.serverUpdateSettings,
          payload: { patch: { mtalkHubRoutingPaused: true } },
        });
        yield* emitServerMessage!({
          _tag: "Exit",
          requestId: "2",
          exit: {
            _tag: "Success",
            value: { mtalkHubRoutingPaused: true, mtalkUsageOwnAgySignIn: true },
          },
        });
        expect(received[1]).toMatchObject({
          _tag: "Exit",
          requestId: "2",
          exit: {
            _tag: "Success",
            value: { veloHubRoutingPaused: true, veloUsageOwnAgySignIn: true },
          },
        });

        // 3. Old server: subscribeServerConfig chunks normalize legacy settings and settingsPatched.
        yield* wrapped.send(0, {
          _tag: "Request",
          id: "3",
          tag: WS_METHODS.subscribeServerConfig,
          payload: {},
          headers: [],
        } as never);
        yield* emitServerMessage!({
          _tag: "Chunk",
          requestId: "3",
          values: [
            {
              version: 1,
              type: "settingsPatched",
              payload: {
                set: { mtalkReviewGateRepository: "org/repo" },
                reset: ["mtalkHubRoutingPaused"],
              },
            },
          ],
        });
        expect(received[2]).toMatchObject({
          _tag: "Chunk",
          requestId: "3",
          values: [
            {
              version: 1,
              type: "settingsPatched",
              payload: {
                set: { veloReviewGateRepository: "org/repo" },
                reset: ["veloHubRoutingPaused"],
              },
            },
          ],
        });

        // 4. Once a server advertises veloRpcMethods: true, subsequent velo.* RPCs and patches pass through untouched.
        yield* emitServerMessage!({
          _tag: "Chunk",
          requestId: "3",
          values: [
            { version: 1, type: "snapshot", config: { veloRpcMethods: true, settings: {} } },
          ],
        });
        yield* wrapped.send(0, {
          _tag: "Request",
          id: "4",
          tag: WS_METHODS.veloUpdateCheck,
          payload: {},
          headers: [],
        } as never);
        yield* wrapped.send(0, {
          _tag: "Request",
          id: "5",
          tag: WS_METHODS.serverUpdateSettings,
          payload: { patch: { veloHubRoutingPaused: false } },
          headers: [],
        } as never);
        expect(sent[3]).toMatchObject({
          _tag: "Request",
          id: "4",
          tag: WS_METHODS.veloUpdateCheck,
        });
        expect(sent[4]).toMatchObject({
          _tag: "Request",
          id: "5",
          tag: WS_METHODS.serverUpdateSettings,
          payload: { patch: { veloHubRoutingPaused: false } },
        });
      }),
  );
});
