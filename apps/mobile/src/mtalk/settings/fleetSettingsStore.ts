import { fleetSettingsSnapshotOf } from "@t3tools/client-runtime/mtalk/fleetSettings";
import type {
  EnvironmentId,
  FleetServerSettingEntryKey,
  FleetSettingsResetInput,
  FleetSettingsResolveJoinInput,
  FleetSettingsSetOverrideInput,
  FleetSettingsSnapshot,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import { rawServerSettingKeyToFleetEntryKey } from "@t3tools/shared/mtalk/fleetSettings";
import { AsyncResult } from "effect/reactivity";
import type { SettingsTarget } from "../../features/settings/settings-environment-filter";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export function getMobileFleetSettingsSnapshot(
  target: Pick<SettingsTarget, "serverConfig"> | null | undefined,
): FleetSettingsSnapshot | null {
  return fleetSettingsSnapshotOf(target?.serverConfig);
}

export function fleetEntryKeysForMobileServerSettings(
  settingKeys: readonly string[],
): readonly FleetServerSettingEntryKey[] {
  const keys = new Set<FleetServerSettingEntryKey>();
  for (const rawKey of settingKeys) {
    const entryKey = rawServerSettingKeyToFleetEntryKey(rawKey);
    if (entryKey !== null) keys.add(entryKey);
  }
  return [...keys];
}

/**
 * Filters a multi-environment mobile server-settings write batch:
 * - Drops Fleet-synced keys for any target that has a `Local only` override for that entry.
 * - For targets sharing a fleet repo, sends each Fleet-synced key to at most one non-overridden
 *   fleet-connected Mac so poke-and-pull propagates it without duplicate GitHub commits.
 */
export function filterMobileScopedFleetWrites<
  T extends { readonly environmentId: EnvironmentId; readonly patch: ServerSettingsPatch },
>(targets: readonly SettingsTarget[], writes: readonly T[]): readonly T[] {
  if (writes.length <= 1) return writes;

  const targetById = new Map(targets.map((target) => [target.environmentId, target]));
  const writtenFleetKeyRepos = new Set<string>();
  const result: T[] = [];

  for (const write of writes) {
    const target = targetById.get(write.environmentId);
    const snapshot = fleetSettingsSnapshotOf(target?.serverConfig);
    if (!snapshot?.fleetConnected) {
      result.push(write);
      continue;
    }
    const overrides = new Set<string>(snapshot.overrideKeys);
    const canDedupeRepo =
      snapshot.writable &&
      !snapshot.devServerBlocked &&
      snapshot.pausedReason === null &&
      snapshot.configRepoFullName !== null;
    const targetWrittenSlots = new Set<string>();

    const filtered: Record<string, unknown> = {};
    let changed = false;

    for (const [key, value] of Object.entries(write.patch)) {
      const entryKey = rawServerSettingKeyToFleetEntryKey(key);
      if (entryKey !== null) {
        if (overrides.has(entryKey)) {
          changed = true;
          continue;
        }
        if (canDedupeRepo) {
          const dedupeKey = `${snapshot.configRepoFullName}\0${entryKey}`;
          if (writtenFleetKeyRepos.has(dedupeKey)) {
            changed = true;
            continue;
          }
          targetWrittenSlots.add(dedupeKey);
        }
      }
      filtered[key] = value;
    }

    for (const slot of targetWrittenSlots) {
      writtenFleetKeyRepos.add(slot);
    }

    const nextPatch = changed ? (filtered as ServerSettingsPatch) : write.patch;
    if (Object.keys(nextPatch).length > 0) {
      result.push(changed ? { ...write, patch: nextPatch } : write);
    }
  }

  return result;
}

export function useMobileFleetSettingsActions() {
  const atoms = serverEnvironment.fleetSettings;
  const setOverrideCmd = useAtomCommand(atoms?.setOverride, "Set fleet setting override");
  const resetCmd = useAtomCommand(atoms?.reset, "Reset fleet setting override");
  const resolveJoinCmd = useAtomCommand(atoms?.resolveJoin, "Resolve fleet settings join");
  const syncNowCmd = useAtomCommand(atoms?.syncNow, "Sync fleet settings");

  return {
    setOverride: async (
      environmentId: EnvironmentId,
      input: FleetSettingsSetOverrideInput,
    ): Promise<FleetSettingsSnapshot | null> => {
      const result = await setOverrideCmd({ environmentId, input });
      return AsyncResult.isSuccess(result) ? result.value : null;
    },
    reset: async (
      environmentId: EnvironmentId,
      input: FleetSettingsResetInput,
    ): Promise<FleetSettingsSnapshot | null> => {
      const result = await resetCmd({ environmentId, input });
      return AsyncResult.isSuccess(result) ? result.value : null;
    },
    resolveJoin: async (
      environmentId: EnvironmentId,
      input: FleetSettingsResolveJoinInput,
    ): Promise<FleetSettingsSnapshot | null> => {
      const result = await resolveJoinCmd({ environmentId, input });
      return AsyncResult.isSuccess(result) ? result.value : null;
    },
    syncNow: async (environmentId: EnvironmentId): Promise<FleetSettingsSnapshot | null> => {
      const result = await syncNowCmd({ environmentId, input: undefined });
      return AsyncResult.isSuccess(result) ? result.value : null;
    },
  };
}
