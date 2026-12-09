import { latestUsageHost } from "@t3tools/shared/mtalk/usage/host";
import {
  AuthSettingsWriteScope,
  sessionGrantsScope,
  type AuthSessionState,
  type EnvironmentId,
  type ServerSettings,
} from "@t3tools/contracts";
import { WS_METHODS } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../../connection/registry.ts";
import { createEnvironmentRpcCommand } from "../../state/runtime.ts";

export function createUsageSourceAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    accounts: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:usage:accounts:list",
      tag: WS_METHODS.mtalkHubAccountsList,
    }),
    accountCommand: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:usage:accounts:command",
      tag: WS_METHODS.mtalkHubAccountsCommand,
    }),
    setHost: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:usage:host:set",
      tag: WS_METHODS.mtalkUsageHostSet,
    }),
    clearHost: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:usage:host:clear",
      tag: WS_METHODS.mtalkUsageHostClear,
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

/** Every client uses the selected usage host's settings, including during a reading fallback. */
export function createUsageAccountOrderAtom(input: {
  readonly presentations: Atom.Atom<
    ReadonlyMap<
      EnvironmentId,
      {
        readonly connection: { readonly phase: string };
        readonly serverConfig: { readonly mtalkUsageHost?: unknown } | null;
      }
    >
  >;
  readonly settings: (id: EnvironmentId) => Atom.Atom<ServerSettings | null>;
  readonly permission: (id: EnvironmentId) => Atom.Atom<boolean>;
  readonly session: (
    id: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
}) {
  return Atom.make((get) => {
    const presentations = get(input.presentations);
    const environmentId =
      latestUsageHost(presentations)?.environmentId ?? [...presentations.keys()].sort()[0] ?? null;
    const settings = environmentId ? get(input.settings(environmentId)) : null;
    const sessionResult = environmentId ? get(input.session(environmentId)) : null;
    const session =
      sessionResult && sessionResult._tag !== "Failure"
        ? AsyncResult.getOrElse(sessionResult, () => null)
        : null;
    return {
      environmentId,
      order: settings?.usageAccountOrder ?? [],
      canEdit:
        environmentId !== null &&
        settings !== null &&
        session !== null &&
        sessionGrantsScope(session, AuthSettingsWriteScope) &&
        presentations.get(environmentId)?.connection.phase === "connected" &&
        get(input.permission(environmentId)),
    };
  });
}
