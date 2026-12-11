import { WS_METHODS, type FleetSettingsSnapshot } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../../connection/registry.ts";
import { createEnvironmentRpcCommand } from "../../state/runtime.ts";

export function supportsFleetSettings(
  config: { readonly mtalkFleetSettings?: boolean } | null | undefined,
): boolean {
  return config?.mtalkFleetSettings === true;
}

export function fleetSettingsSnapshotOf(
  config: { readonly mtalkFleetSettingsSnapshot?: FleetSettingsSnapshot } | null | undefined,
): FleetSettingsSnapshot | null {
  return config?.mtalkFleetSettingsSnapshot ?? null;
}

export function createFleetSettingsAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    get: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleetSettings:get",
      tag: WS_METHODS.mtalkFleetSettingsGet,
    }),
    syncNow: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleetSettings:syncNow",
      tag: WS_METHODS.mtalkFleetSettingsSyncNow,
    }),
    setOverride: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleetSettings:setOverride",
      tag: WS_METHODS.mtalkFleetSettingsSetOverride,
    }),
    reset: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleetSettings:reset",
      tag: WS_METHODS.mtalkFleetSettingsReset,
    }),
    resolveJoin: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleetSettings:resolveJoin",
      tag: WS_METHODS.mtalkFleetSettingsResolveJoin,
    }),
  };
}
