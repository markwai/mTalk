import {
  createFleetSettingsAtoms,
  fleetSettingsSnapshotOf,
  supportsFleetSettings,
} from "@t3tools/client-runtime/mtalk/fleetSettings";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type FleetServerSettingEntryKey,
  type FleetSettingsResetInput,
  type FleetSettingsResolveJoinInput,
  type FleetSettingsSetOverrideInput,
  type FleetSettingsSnapshot,
  type ServerConfig,
  type ServerSettingsPatch,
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

/**
 * Drops Fleet-synced keys from client fan-out between fleet-capable Macs (poke-and-pull handles
 * them) and never fans out source-overridden keys even toward older Macs.
 */
export function filterFanoutPatchForFleet(input: {
  readonly sourceId: EnvironmentId | null;
  readonly targetId: EnvironmentId;
  readonly sourceConfig:
    | Pick<ServerConfig, "mtalkFleetSettings" | "mtalkFleetSettingsSnapshot">
    | null
    | undefined;
  readonly targetConfig:
    | Pick<ServerConfig, "mtalkFleetSettings" | "mtalkFleetSettingsSnapshot">
    | null
    | undefined;
  readonly patch: ServerSettingsPatch;
}): ServerSettingsPatch {
  if (input.sourceId === input.targetId) return input.patch;

  const sourceSupports = supportsFleetSettings(input.sourceConfig);
  const targetSupports = supportsFleetSettings(input.targetConfig);
  const sourceSnap = fleetSettingsSnapshotOf(input.sourceConfig);
  const targetSnap = fleetSettingsSnapshotOf(input.targetConfig);

  // Fail closed when fleet settings are supported and connected (or snapshot not yet hydrated).
  const dropAllFleetKeys =
    sourceSupports &&
    targetSupports &&
    (sourceSnap === null || sourceSnap.fleetConnected) &&
    (targetSnap === null || targetSnap.fleetConnected);

  const sourceOverrides = new Set<string>(sourceSnap?.overrideKeys ?? []);
  const targetOverrides = new Set<string>(targetSnap?.overrideKeys ?? []);
  const filtered: Record<string, unknown> = {};
  let changed = false;

  for (const [key, value] of Object.entries(input.patch)) {
    const entryKey = rawServerSettingKeyToFleetEntryKey(key);
    if (
      entryKey !== null &&
      (dropAllFleetKeys || sourceOverrides.has(entryKey) || targetOverrides.has(entryKey))
    ) {
      changed = true;
      continue;
    }
    filtered[key] = value;
  }

  return changed ? (filtered as ServerSettingsPatch) : input.patch;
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
