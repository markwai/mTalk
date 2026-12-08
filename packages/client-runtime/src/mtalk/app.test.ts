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
  MTALK_APP_PROJECT_ID,
  ProjectId,
  type MtalkConfigChange,
  type MtalkPendingChange,
} from "@t3tools/contracts";

import { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createMtalkAppEnvironmentAtoms,
  canConfirmMtalkPendingChange,
  canUndoMtalkConfigChange,
  findMtalkAppProject,
  formatMtalkConfigFullValue,
  isMtalkAppProject,
  isMtalkConfigDiffTruncated,
  mtalkConfigActorKind,
  mtalkConfigCommandError,
  mtalkConfigDiffTarget,
  mtalkConfigChangesInput,
  mtalkConfigUndoNeedsReview,
  settleMtalkConfigAction,
  summarizeMtalkConfigValue,
  withoutIdleMtalkAppProjects,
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

describe("Your mTalk App project visibility", () => {
  const projects = [project(mac, code), project(mac, MTALK_APP_PROJECT_ID)];

  it("recognizes the reserved project", () => {
    expect(isMtalkAppProject(project(mac, MTALK_APP_PROJECT_ID))).toBe(true);
    expect(isMtalkAppProject(project(mac, code))).toBe(false);
  });

  it("hides the reserved project while it has no open thread", () => {
    expect(withoutIdleMtalkAppProjects(projects, [thread(mac, code)])).toEqual([
      project(mac, code),
    ]);
    expect(
      withoutIdleMtalkAppProjects(projects, [
        thread(mac, MTALK_APP_PROJECT_ID, "2026-12-01T00:00:00.000Z"),
      ]),
    ).toEqual([project(mac, code)]);
  });

  it("treats a deleted thread as no thread", () => {
    expect(
      withoutIdleMtalkAppProjects(projects, [
        thread(mac, MTALK_APP_PROJECT_ID, null, "2026-12-01T00:00:00.000Z"),
      ]),
    ).toEqual([project(mac, code)]);
  });

  it("shows it while an open thread exists on the same machine only", () => {
    expect(withoutIdleMtalkAppProjects(projects, [thread(mac, MTALK_APP_PROJECT_ID)])).toEqual(
      projects,
    );
    expect(withoutIdleMtalkAppProjects(projects, [thread(laptop, MTALK_APP_PROJECT_ID)])).toEqual([
      project(mac, code),
    ]);
  });

  it("keeps the input array when there is nothing to hide", () => {
    const plain = [project(mac, code)];
    expect(withoutIdleMtalkAppProjects(plain, [])).toBe(plain);
    expect(withoutIdleMtalkAppProjects(projects, [thread(mac, MTALK_APP_PROJECT_ID)])).toBe(
      projects,
    );
  });

  it("returns the same list across thread updates that hide the same machines", () => {
    const first = withoutIdleMtalkAppProjects(projects, [thread(mac, code)]);
    expect(withoutIdleMtalkAppProjects(projects, [thread(mac, code), thread(laptop, code)])).toBe(
      first,
    );
  });

  it("finds the reserved project on one machine", () => {
    expect(findMtalkAppProject(projects, mac)).toEqual(project(mac, MTALK_APP_PROJECT_ID));
    expect(findMtalkAppProject(projects, laptop)).toBeNull();
    expect(findMtalkAppProject(projects, null)).toBeNull();
  });
});

describe("Recent changes helpers", () => {
  const change: MtalkConfigChange = {
    changeId: "c1",
    diff,
    tier: "tier1",
    actor: "client:abc",
    appliedAt: "2026-12-08T00:00:00.000Z",
    revertedAt: null,
  };

  it("names who made a change", () => {
    expect(mtalkConfigActorKind("client:abc")).toBe("settings");
    expect(mtalkConfigActorKind("cli:abc")).toBe("cli");
    expect(mtalkConfigActorKind("outside-client")).toBe("agent");
    expect(mtalkConfigActorKind("thread-1")).toBe("thread");
  });

  it("summarizes values and unset sides", () => {
    expect(summarizeMtalkConfigValue(true, true)).toBe("true");
    expect(summarizeMtalkConfigValue("dark", true)).toBe("dark");
    expect(summarizeMtalkConfigValue(undefined, false)).toBeNull();
    const long = summarizeMtalkConfigValue("x".repeat(200), true);
    expect(long).toHaveLength(80);
    expect(long?.endsWith("…")).toBe(true);
  });

  it("shows a whole value, pretty-printed, for review", () => {
    const servers = { github: { command: "npx", args: ["-y", "@modelcontextprotocol/server"] } };
    expect(formatMtalkConfigFullValue(servers, true)).toBe(JSON.stringify(servers, null, 2));
    expect(formatMtalkConfigFullValue("x".repeat(200), true)).toBe("x".repeat(200));
    expect(formatMtalkConfigFullValue("[redacted]", true)).toBe("[redacted]");
    expect(formatMtalkConfigFullValue(undefined, false)).toBeNull();
    expect(formatMtalkConfigFullValue(null, true)).toBe("null");
  });

  it("flags a diff whose summary was cut short", () => {
    expect(isMtalkConfigDiffTruncated(diff)).toBe(false);
    expect(isMtalkConfigDiffTruncated({ ...diff, after: "x".repeat(81) })).toBe(true);
    expect(
      isMtalkConfigDiffTruncated({ ...diff, before: "x".repeat(81), beforeExists: false }),
    ).toBe(false);
  });

  it("reviews Undo for every change above tier 1", () => {
    expect(mtalkConfigUndoNeedsReview(change)).toBe(false);
    expect(mtalkConfigUndoNeedsReview({ ...change, tier: "tier2" })).toBe(true);
    expect(mtalkConfigUndoNeedsReview({ ...change, tier: "tier3" })).toBe(true);
  });

  it("reports command failures, and nothing for success or interruption", () => {
    expect(mtalkConfigCommandError(AsyncResult.success(null))).toBeNull();
    expect(mtalkConfigCommandError(AsyncResult.failure(Cause.interrupt()))).toBeNull();
    expect(
      mtalkConfigCommandError(AsyncResult.failure(Cause.fail({ message: "Config changed." }))),
    ).toBe("Config changed.");
    expect(mtalkConfigCommandError(AsyncResult.failure(Cause.fail({ code: "storage" })))).toBe("");
  });

  it("formats the changed path", () => {
    expect(mtalkConfigDiffTarget(diff)).toBe("serverSettings.enableAssistantStreaming");
    expect(mtalkConfigDiffTarget({ ...diff, scope: "keybindings", path: "" })).toBe("keybindings");
  });

  it("offers Undo only until a change is reverted", () => {
    expect(canUndoMtalkConfigChange(change)).toBe(true);
    expect(canUndoMtalkConfigChange({ ...change, revertedAt: "2026-12-08T01:00:00.000Z" })).toBe(
      false,
    );
  });

  it("offers Approve only for a pending change that carries its token", () => {
    const pending: MtalkPendingChange = {
      pendingId: "p1",
      confirmationToken: "token",
      diff,
      actor: "thread-1",
      expiresAt: "2026-12-08T00:15:00.000Z",
    };
    expect(canConfirmMtalkPendingChange(pending)).toBe(true);
    const { confirmationToken: _, ...withoutToken } = pending;
    expect(canConfirmMtalkPendingChange(withoutToken)).toBe(false);
  });
});

describe("createMtalkAppEnvironmentAtoms", () => {
  const runtime = Atom.runtime(
    Layer.succeed(EnvironmentRegistry, {
      run: (_id: EnvironmentId, effect: Effect.Effect<unknown>) => effect,
    } as unknown as EnvironmentRegistry["Service"]),
  );
  const atoms = createMtalkAppEnvironmentAtoms(runtime);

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

describe("settleMtalkConfigAction", () => {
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
        settleMtalkConfigAction({ registry, lists: [list, offScreen], acted, id: "c1", exit }),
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
    expect(mtalkConfigChangesInput(false)).toEqual({});
    expect(mtalkConfigChangesInput(true)).toEqual({ limit: 200 });
  });
});
