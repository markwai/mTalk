// mTalk's device-hold case; upstream's own permission coverage lives in
// stories/CommandPermissions.story.ts.
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { RpcSession } from "../rpc/session.ts";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  WS_METHODS,
  type AuthSessionState,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { AVAILABLE_CONNECTION_STATE, BearerConnectionTarget } from "../connection/model.ts";
import { createDeviceEnvironmentAtoms } from "./device.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));
const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.initial()),
);
const env = EnvironmentId.make("target");
const grant = (allowed: boolean): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: allowed ? [AuthOrchestrationOperateScope] : [],
  permissions: allowed ? [AuthOrchestrationOperateScope] : [],
});
const setup = Effect.gen(function* () {
  const registry = AtomRegistry.make();
  registry.mount(sessions(env));
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  return registry;
});

const connectedRuntime = Effect.fn("CommandPermissionsTest.connectedRuntime")(function* (
  client: object,
) {
  const supervisor = {
    target: new BearerConnectionTarget({
      environmentId: env,
      label: "Test",
      connectionId: "test",
    }),
    session: yield* SubscriptionRef.make(Option.some({ client } as unknown as RpcSession)),
    state: yield* SubscriptionRef.make({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected" as const,
    }),
  } as EnvironmentSupervisor["Service"];
  return Atom.runtime(
    Layer.succeed(EnvironmentRegistry, {
      run: (id, effect) => {
        expect(id).toBe(env);
        return Effect.provideService(effect, EnvironmentSupervisor, supervisor);
      },
      followStream: (id, stream) => {
        expect(id).toBe(env);
        return Stream.provideService(stream, EnvironmentSupervisor, supervisor);
      },
    } as EnvironmentRegistry["Service"]),
  );
});

it.effect("sends an authorized Keep running without waiting for a device listing", () =>
  Effect.gen(function* () {
    const registry = yield* setup;
    const listing = yield* Deferred.make<void>();
    const keep = vi.fn(() => Effect.void);
    const commands = createDeviceEnvironmentAtoms(
      yield* connectedRuntime({
        [WS_METHODS.deviceList]: () =>
          Deferred.succeed(listing, undefined).pipe(Effect.andThen(Effect.never)),
        [WS_METHODS.simulatorCleanup]: keep,
      }),
    );
    registry.set(sessions(env), AsyncResult.success(grant(true)));
    const pending = yield* Effect.forkChild(
      commands.list.run(registry, { environmentId: env, input: {} }),
    );
    yield* Deferred.await(listing);
    const input = { deviceId: "simulator", bootId: "current", action: "keep" as const };
    const hold = commands.simulatorCleanup.run(registry, { environmentId: env, input });
    const sent = yield* Effect.forkChild(hold, { startImmediately: true });
    expect(keep).toHaveBeenCalledExactlyOnceWith(input);
    yield* Fiber.interrupt(pending);
    yield* Fiber.join(sent);
    registry.set(sessions(env), AsyncResult.success(grant(false)));
    expect((yield* Effect.flip(hold))._tag).toBe("EnvironmentAuthorizationError");
    expect(keep).toHaveBeenCalledTimes(1);
  }),
);
