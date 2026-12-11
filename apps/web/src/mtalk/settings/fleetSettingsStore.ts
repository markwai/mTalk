import { useAtomValue } from "@effect/atom-react";
import {
  createFleetSettingsAtoms,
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
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { rawServerSettingKeyToFleetEntryKey } from "@t3tools/shared/mtalk/fleetSettings";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect } from "react";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useServerConfigs } from "../../state/entities";

export const fleetSettingsAtoms = createFleetSettingsAtoms(connectionAtomRuntime);

/** Cached snapshots per connected fleet-capable environment. */
export const fleetSettingsSnapshotsAtom = Atom.make<
  ReadonlyMap<EnvironmentId, FleetSettingsSnapshot>
>(new Map());

const inflightLoads = new Map<EnvironmentId, Promise<FleetSettingsSnapshot | null>>();

function setCachedSnapshot(environmentId: EnvironmentId, snapshot: FleetSettingsSnapshot) {
  appAtomRegistry.update(fleetSettingsSnapshotsAtom, (prev) => {
    const next = new Map(prev);
    next.set(environmentId, snapshot);
    return next;
  });
}

export function getCachedFleetSettingsSnapshot(
  environmentId: EnvironmentId,
): FleetSettingsSnapshot | null {
  return appAtomRegistry.get(fleetSettingsSnapshotsAtom).get(environmentId) ?? null;
}

/**
 * Strips Fleet-synced keys from `patch` that are explicitly marked `Local only` on `targetId`,
 * so connected-Mac fan-out never clobbers a Mac's local override.
 */
export function stripLocallyOverriddenKeys(
  targetId: EnvironmentId,
  patch: ServerSettingsPatch,
): ServerSettingsPatch {
  const snapshot = getCachedFleetSettingsSnapshot(targetId);
  if (!snapshot || !snapshot.fleetConnected || snapshot.overrideKeys.length === 0) return patch;
  const overrides = new Set<string>(snapshot.overrideKeys);
  const filtered: Record<string, unknown> = {};
  let stripped = false;
  for (const [key, value] of Object.entries(patch)) {
    const entryKey = rawServerSettingKeyToFleetEntryKey(key);
    if (entryKey !== null && overrides.has(entryKey)) {
      stripped = true;
      continue;
    }
    filtered[key] = value;
  }
  return stripped ? (filtered as ServerSettingsPatch) : patch;
}

export async function refreshFleetSettingsSnapshot(
  environmentId: EnvironmentId,
): Promise<FleetSettingsSnapshot | null> {
  const existing = inflightLoads.get(environmentId);
  if (existing) return existing;
  const task = (async () => {
    try {
      const result = await runAtomCommand(appAtomRegistry, fleetSettingsAtoms.get, {
        environmentId,
        input: undefined,
      });
      if (AsyncResult.isSuccess(result)) {
        setCachedSnapshot(environmentId, result.value);
        return result.value;
      }
      return null;
    } catch {
      return null;
    } finally {
      inflightLoads.delete(environmentId);
    }
  })();
  inflightLoads.set(environmentId, task);
  return task;
}

export async function setFleetSettingOverride(
  environmentId: EnvironmentId,
  input: FleetSettingsSetOverrideInput,
): Promise<FleetSettingsSnapshot | null> {
  const result = await runAtomCommand(appAtomRegistry, fleetSettingsAtoms.setOverride, {
    environmentId,
    input,
  });
  if (AsyncResult.isSuccess(result)) {
    setCachedSnapshot(environmentId, result.value);
    return result.value;
  }
  return null;
}

export async function resetFleetSettingOverride(
  environmentId: EnvironmentId,
  input: FleetSettingsResetInput,
): Promise<FleetSettingsSnapshot | null> {
  const result = await runAtomCommand(appAtomRegistry, fleetSettingsAtoms.reset, {
    environmentId,
    input,
  });
  if (AsyncResult.isSuccess(result)) {
    setCachedSnapshot(environmentId, result.value);
    return result.value;
  }
  return null;
}

export async function resolveFleetSettingsJoin(
  environmentId: EnvironmentId,
  input: FleetSettingsResolveJoinInput,
): Promise<FleetSettingsSnapshot | null> {
  const result = await runAtomCommand(appAtomRegistry, fleetSettingsAtoms.resolveJoin, {
    environmentId,
    input,
  });
  if (AsyncResult.isSuccess(result)) {
    setCachedSnapshot(environmentId, result.value);
    return result.value;
  }
  return null;
}

export async function syncFleetSettingsNow(
  environmentId: EnvironmentId,
): Promise<FleetSettingsSnapshot | null> {
  const result = await runAtomCommand(appAtomRegistry, fleetSettingsAtoms.syncNow, {
    environmentId,
    input: undefined,
  });
  if (AsyncResult.isSuccess(result)) {
    setCachedSnapshot(environmentId, result.value);
    return result.value;
  }
  return null;
}

/** Subscribes to cached fleet-settings snapshots and loads missing ones for capable environments. */
export function useFleetSettingsSnapshots(
  environmentIds: readonly EnvironmentId[],
): ReadonlyMap<EnvironmentId, FleetSettingsSnapshot> {
  const snapshots = useAtomValue(fleetSettingsSnapshotsAtom);
  const serverConfigs = useServerConfigs();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Hydrates the per-environment fleet settings RPC cache while Settings rows are mounted.
  useEffect(() => {
    for (const id of environmentIds) {
      const config = serverConfigs.get(id);
      if (!supportsFleetSettings(config)) continue;
      void refreshFleetSettingsSnapshot(id);
    }
  }, [environmentIds, serverConfigs]);

  return snapshots;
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
