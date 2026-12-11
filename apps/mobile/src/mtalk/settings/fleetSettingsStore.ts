import { useAtomValue } from "@effect/atom-react";
import {
  createFleetSettingsAtoms,
  supportsFleetSettings,
} from "@t3tools/client-runtime/mtalk/fleetSettings";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  FleetSettingsResetInput,
  FleetSettingsResolveJoinInput,
  FleetSettingsSetOverrideInput,
  FleetSettingsSnapshot,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import { rawServerSettingKeyToFleetEntryKey } from "@t3tools/shared/mtalk/fleetSettings";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect } from "react";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import type { SettingsTarget } from "../../features/settings/settings-environment-filter";

export const mobileFleetSettingsAtoms = createFleetSettingsAtoms(connectionAtomRuntime);

export const mobileFleetSettingsSnapshotsAtom = Atom.make<
  ReadonlyMap<EnvironmentId, FleetSettingsSnapshot>
>(new Map());

const inflightLoads = new Map<EnvironmentId, Promise<FleetSettingsSnapshot | null>>();

function setCachedSnapshot(environmentId: EnvironmentId, snapshot: FleetSettingsSnapshot) {
  appAtomRegistry.update(mobileFleetSettingsSnapshotsAtom, (prev) => {
    const next = new Map(prev);
    next.set(environmentId, snapshot);
    return next;
  });
}

export function stripMobileLocallyOverriddenKeys(
  targetId: EnvironmentId,
  patch: ServerSettingsPatch,
): ServerSettingsPatch {
  const snapshot = appAtomRegistry.get(mobileFleetSettingsSnapshotsAtom).get(targetId) ?? null;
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

export async function refreshMobileFleetSettingsSnapshot(
  environmentId: EnvironmentId,
): Promise<FleetSettingsSnapshot | null> {
  const existing = inflightLoads.get(environmentId);
  if (existing) return existing;
  const task = (async () => {
    try {
      const result = await runAtomCommand(appAtomRegistry, mobileFleetSettingsAtoms.get, {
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

export async function setMobileFleetSettingOverride(
  environmentId: EnvironmentId,
  input: FleetSettingsSetOverrideInput,
): Promise<FleetSettingsSnapshot | null> {
  const result = await runAtomCommand(appAtomRegistry, mobileFleetSettingsAtoms.setOverride, {
    environmentId,
    input,
  });
  if (AsyncResult.isSuccess(result)) {
    setCachedSnapshot(environmentId, result.value);
    return result.value;
  }
  return null;
}

export async function resetMobileFleetSettingOverride(
  environmentId: EnvironmentId,
  input: FleetSettingsResetInput,
): Promise<FleetSettingsSnapshot | null> {
  const result = await runAtomCommand(appAtomRegistry, mobileFleetSettingsAtoms.reset, {
    environmentId,
    input,
  });
  if (AsyncResult.isSuccess(result)) {
    setCachedSnapshot(environmentId, result.value);
    return result.value;
  }
  return null;
}

export async function resolveMobileFleetSettingsJoin(
  environmentId: EnvironmentId,
  input: FleetSettingsResolveJoinInput,
): Promise<FleetSettingsSnapshot | null> {
  const result = await runAtomCommand(appAtomRegistry, mobileFleetSettingsAtoms.resolveJoin, {
    environmentId,
    input,
  });
  if (AsyncResult.isSuccess(result)) {
    setCachedSnapshot(environmentId, result.value);
    return result.value;
  }
  return null;
}

export async function syncMobileFleetSettingsNow(
  environmentId: EnvironmentId,
): Promise<FleetSettingsSnapshot | null> {
  const result = await runAtomCommand(appAtomRegistry, mobileFleetSettingsAtoms.syncNow, {
    environmentId,
    input: undefined,
  });
  if (AsyncResult.isSuccess(result)) {
    setCachedSnapshot(environmentId, result.value);
    return result.value;
  }
  return null;
}

export function useMobileFleetSettingsSnapshots(
  targets: readonly SettingsTarget[],
): ReadonlyMap<EnvironmentId, FleetSettingsSnapshot> {
  const snapshots = useAtomValue(mobileFleetSettingsSnapshotsAtom);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Hydrates the per-environment fleet settings RPC cache while Mobile Settings is mounted.
  useEffect(() => {
    for (const target of targets) {
      if (!supportsFleetSettings(target.serverConfig)) continue;
      void refreshMobileFleetSettingsSnapshot(target.environmentId);
    }
  }, [targets]);

  return snapshots;
}
