// mTalk's No-project cases; upstream's own project-command coverage lives in
// stories/ProjectCommands.story.ts.
import { describe, expect, it } from "@effect/vitest";
import {
  AuthFilesystemWriteScope,
  EnvironmentId,
  ProjectId,
  type AuthSessionState,
  type ScopedProjectRef,
  type ServerConfig,
  WS_METHODS,
} from "@t3tools/contracts";
import { vi } from "vite-plus/test";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";
import { AVAILABLE_CONNECTION_STATE, BearerConnectionTarget } from "../connection/model.ts";

import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import type { EnvironmentProject } from "./models.ts";
import { createProjectEnvironmentAtoms } from "./projectCommands.ts";
import { createEnvironmentProjectAtoms } from "./projectEntities.ts";
import { v2Project, v2ShellSnapshot } from "./orchestrationV2TestFixtures.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));
const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(AsyncResult.initial()),
);
const PROJECT_ID = ProjectId.make("scratch");
const PROJECT = {
  id: PROJECT_ID,
  environmentId: ENVIRONMENT_ID,
  workspaceRoot: "/scratch",
  isScratch: true,
} as EnvironmentProject;

const makeHarness = Effect.fn("TestProjectCommands.makeHarness")(function* (
  projectAtom?: (ref: ScopedProjectRef) => Atom.Atom<EnvironmentProject | null>,
) {
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new BearerConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Test",
      connectionId: "test",
    }),
    session: yield* SubscriptionRef.make(
      Option.some({
        client: {
          [WS_METHODS.projectsEnsureScratch]: () => Effect.succeed({ projectId: PROJECT_ID }),
        },
      } as unknown as RpcSession),
    ),
    state: yield* SubscriptionRef.make({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected" as const,
    }),
  } as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
        run: (_environmentId, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        followStream: (_environmentId, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size)),
      ),
    ),
  );
  const storedProject = Atom.make<EnvironmentProject | null>(null);
  const commands = createProjectEnvironmentAtoms(runtime, {
    projectAtom:
      projectAtom ??
      ((ref: ScopedProjectRef) =>
        ref.environmentId === ENVIRONMENT_ID && ref.projectId === PROJECT_ID
          ? storedProject
          : Atom.make(null)),
  });
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  registry.set(
    sessions(ENVIRONMENT_ID),
    AsyncResult.success({
      authenticated: true,
      auth: {
        policy: "remote-reachable" as const,
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "test",
      },
      scopes: [AuthFilesystemWriteScope],
      permissions: [AuthFilesystemWriteScope],
    }),
  );
  const openScratch = Effect.exit(
    commands.openScratch.run(registry, { environmentId: ENVIRONMENT_ID, input: {} }),
  );
  return { registry, storedProject, openScratch };
});

describe("openScratch", () => {
  it.effect("waits for a project to be marked scratch by a late config snapshot", () =>
    Effect.gen(function* () {
      const config = Atom.make<Pick<ServerConfig, "scratchWorkspaceRoot">>({});
      const snapshot = Atom.make({
        ...v2ShellSnapshot,
        projects: [{ ...v2Project, id: PROJECT_ID, workspaceRoot: "/scratch" }],
      });
      const projects = createEnvironmentProjectAtoms({
        catalogValueAtom: Atom.make({ isReady: true, entries: new Map<EnvironmentId, never>() }),
        snapshotAtom: () => snapshot,
        serverConfigValueAtom: () => config,
      });
      const { registry, openScratch } = yield* makeHarness(projects.projectAtom);
      const opening = yield* Effect.forkChild(openScratch);
      yield* Effect.yieldNow;
      expect(opening.pollUnsafe()).toBeUndefined();
      registry.set(config, { scratchWorkspaceRoot: "/scratch" });
      expect(yield* Fiber.join(opening)).toMatchObject({
        _tag: "Success",
        value: { isScratch: true },
      });
    }),
  );

  it.effect(
    "returns the last project after the budget if an older server never sends the root",
    () =>
      Effect.gen(function* () {
        const { registry, storedProject, openScratch } = yield* makeHarness();
        const { isScratch: _scratch, ...unmarked } = PROJECT;
        const opening = yield* Effect.forkChild(openScratch);
        yield* Effect.yieldNow;
        registry.set(storedProject, unmarked);
        yield* TestClock.adjust("10 seconds");
        expect(yield* Fiber.join(opening)).toMatchObject({ _tag: "Success", value: unmarked });
      }),
  );

  it.effect("fails after the budget when no project was ever loaded", () =>
    Effect.gen(function* () {
      const { openScratch } = yield* makeHarness();
      const opening = yield* Effect.forkChild(openScratch);
      yield* TestClock.adjust("10 seconds");
      expect(yield* Fiber.join(opening)).toMatchObject({ _tag: "Failure" });
    }),
  );
});
