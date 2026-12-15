import { latestUsageHost } from "@t3tools/shared/mtalk/usage/host";
import {
  AuthSettingsWriteScope,
  DEFAULT_USAGE_CARD,
  sessionGrantsScope,
  type AuthSessionState,
  type EnvironmentId,
  type ServerSettings,
} from "@t3tools/contracts";
import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../../connection/registry.ts";
import { createEnvironmentRpcCommand } from "../../state/runtime.ts";

export function createUsageSourceAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  // A pending sign-in blocks the same provider on every hub of this Mac.
  const hubChanges = Atom.family((_id: EnvironmentId) => Atom.make(0));
  return {
    hubChanges,
    gather: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:usage:gather",
      tag: WS_METHODS.mtalkUsageGather,
    }),
    accounts: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:usage:accounts:list",
      tag: WS_METHODS.mtalkHubAccountsList,
    }),
    accountCommand: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:usage:accounts:command",
      tag: WS_METHODS.mtalkHubAccountsCommand,
      onSuccess: ({ environmentId, input }, registry, result) =>
        Effect.sync(() => {
          if (
            input.action !== "status" ||
            !result.snapshot.pending.some((session) => session.id === input.sessionId)
          )
            registry.update(hubChanges(environmentId), (value) => value + 1);
        }),
    }),
    codexFleetGet: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:usage:codexFleet:get",
      tag: WS_METHODS.mtalkCodexFleetAccountsGet,
    }),
    codexFleetSave: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:usage:codexFleet:save",
      tag: WS_METHODS.mtalkCodexFleetAccountsSave,
    }),
    hubRoutingGet: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:usage:hubRouting:get",
      tag: WS_METHODS.mtalkHubRoutingGet,
    }),
    hubRoutingSave: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:usage:hubRouting:save",
      tag: WS_METHODS.mtalkHubRoutingSave,
    }),
    hubRoutingRun: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:usage:hubRouting:run",
      tag: WS_METHODS.mtalkHubRoutingRun,
    }),
    setHost: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:usage:host:set",
      tag: WS_METHODS.mtalkUsageHostSet,
    }),
    clearHost: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:usage:host:clear",
      tag: WS_METHODS.mtalkUsageHostClear,
    }),
    testSource: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:usage:test",
      tag: WS_METHODS.mtalkUsageTest,
    }),
    detect: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:usage:detect",
      tag: WS_METHODS.mtalkUsageDetect,
    }),
    addDetected: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:usage:addDetected",
      tag: WS_METHODS.mtalkUsageAddDetected,
    }),
  };
}

type OrderPresentations = ReadonlyMap<
  EnvironmentId,
  {
    readonly entry: { readonly enabled: boolean; readonly unsupportedReason?: unknown };
    readonly connection: { readonly phase: string };
    readonly serverConfig: {
      readonly mtalkUsageHost?: unknown;
      readonly environment: {
        readonly capabilities: {
          readonly usageControls?: boolean;
          readonly usageAccountOrder?: boolean;
        };
      };
    } | null;
  }
>;

function usageAccountOrderHost(presentations: OrderPresentations) {
  const chosen = latestUsageHost(presentations)?.environmentId ?? null;
  const enabled = [...presentations]
    .filter(([, { entry }]) => entry.enabled && entry.unsupportedReason === undefined)
    .map(([id]) => id)
    .sort();
  return {
    environmentId: chosen ?? enabled[0] ?? null,
    hasUsageHost: chosen !== null,
    single: enabled.length === 1,
  };
}

/** Reading failover never changes the owner of the saved order. */
export function createUsageAccountOrderAtom(input: {
  readonly presentations: Atom.Atom<OrderPresentations>;
  readonly settings: (id: EnvironmentId) => Atom.Atom<ServerSettings | null>;
  readonly session: (
    id: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
}) {
  return Atom.make((get) => {
    const presentations = get(input.presentations);
    const { environmentId, hasUsageHost, single } = usageAccountOrderHost(presentations);
    const presentation = environmentId ? presentations.get(environmentId) : null;
    const settings = environmentId ? get(input.settings(environmentId)) : null;
    const sessionResult = environmentId ? get(input.session(environmentId)) : null;
    const session =
      sessionResult && sessionResult._tag !== "Failure"
        ? AsyncResult.getOrElse(sessionResult, () => null)
        : null;
    const writable =
      settings !== null &&
      session !== null &&
      sessionGrantsScope(session, AuthSettingsWriteScope) &&
      presentation?.entry.enabled === true &&
      presentation.entry.unsupportedReason === undefined &&
      presentation.connection.phase === "connected";
    const capabilities = presentation?.serverConfig?.environment.capabilities;
    return {
      environmentId,
      hasUsageHost,
      order: settings?.usageAccountOrder ?? [],
      card: settings?.usageCard ?? DEFAULT_USAGE_CARD,
      canEditCard: writable && capabilities?.usageControls === true,
      canEdit: writable && (hasUsageHost || single) && capabilities?.usageAccountOrder === true,
    };
  });
}
