import {
  createFleetSettingsAtoms,
  fleetSettingsSnapshotOf,
} from "@t3tools/client-runtime/mtalk/fleetSettings";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type FleetServerSettingEntryKey,
  type FleetSettingsResetInput,
  type FleetSettingsResolveJoinInput,
  type FleetSettingsSetOverrideInput,
  type FleetSettingsSnapshot,
} from "@t3tools/contracts";
import { rawServerSettingKeyToFleetEntryKey } from "@t3tools/shared/mtalk/fleetSettings";
import { AsyncResult } from "effect/reactivity";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useServerConfigs } from "../../state/entities";
import { readEnvironment } from "../../state/environments";

export const fleetSettingsAtoms = createFleetSettingsAtoms(connectionAtomRuntime);

export function getLiveFleetSettingsSnapshot(
  environmentId: EnvironmentId,
): FleetSettingsSnapshot | null {
  return fleetSettingsSnapshotOf(readEnvironment(environmentId)?.serverConfig);
}

export async function setFleetSettingOverride(
  environmentId: EnvironmentId,
  input: FleetSettingsSetOverrideInput,
): Promise<FleetSettingsSnapshot | null> {
  const result = await runAtomCommand(appAtomRegistry, fleetSettingsAtoms.setOverride, {
    environmentId,
    input,
  });
  return AsyncResult.isSuccess(result) ? result.value : null;
}

export async function resetFleetSettingOverride(
  environmentId: EnvironmentId,
  input: FleetSettingsResetInput,
): Promise<FleetSettingsSnapshot | null> {
  const result = await runAtomCommand(appAtomRegistry, fleetSettingsAtoms.reset, {
    environmentId,
    input,
  });
  return AsyncResult.isSuccess(result) ? result.value : null;
}

export async function resolveFleetSettingsJoin(
  environmentId: EnvironmentId,
  input: FleetSettingsResolveJoinInput,
): Promise<FleetSettingsSnapshot | null> {
  const result = await runAtomCommand(appAtomRegistry, fleetSettingsAtoms.resolveJoin, {
    environmentId,
    input,
  });
  return AsyncResult.isSuccess(result) ? result.value : null;
}

export async function syncFleetSettingsNow(
  environmentId: EnvironmentId,
): Promise<FleetSettingsSnapshot | null> {
  const result = await runAtomCommand(appAtomRegistry, fleetSettingsAtoms.syncNow, {
    environmentId,
    input: undefined,
  });
  return AsyncResult.isSuccess(result) ? result.value : null;
}

/** Reads live fleet-settings snapshots directly from streamed ServerConfig (zero polling). */
export function useFleetSettingsSnapshots(
  environmentIds: readonly EnvironmentId[],
): ReadonlyMap<EnvironmentId, FleetSettingsSnapshot> {
  const serverConfigs = useServerConfigs();
  const map = new Map<EnvironmentId, FleetSettingsSnapshot>();
  for (const id of environmentIds) {
    const snap = fleetSettingsSnapshotOf(serverConfigs.get(id));
    if (snap !== null) map.set(id, snap);
  }
  return map;
}

export function fleetEntryKeysForServerSettings(
  settingKeys: readonly string[],
): readonly FleetServerSettingEntryKey[] {
  const keys = new Set<FleetServerSettingEntryKey>();
  for (const rawKey of settingKeys) {
    const entryKey = rawServerSettingKeyToFleetEntryKey(rawKey);
    if (entryKey !== null) keys.add(entryKey);
  }
  return [...keys];
}
