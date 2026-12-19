import type { EnvironmentId, FleetSettingsSnapshot } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import type { SettingsTarget } from "../../features/settings/settings-environment-filter";
import {
  fleetEntryKeysForMobileServerSettings,
  getMobileFleetSettingsSnapshot,
  useMobileFleetSettingsActions,
} from "./fleetSettingsStore";

export function FleetSettingBadge({
  environmentId,
  snapshot,
  multiTargets,
  settingKeys,
  serverScoped,
  canWrite,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly snapshot: FleetSettingsSnapshot | null;
  readonly multiTargets?: readonly SettingsTarget[];
  readonly settingKeys: readonly string[];
  readonly serverScoped: boolean;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const actions = useMobileFleetSettingsActions();
  const [busy, setBusy] = useState(false);

  if (!serverScoped || settingKeys.length === 0) {
    return null;
  }

  const entryKeys = fleetEntryKeysForMobileServerSettings(settingKeys);

  // Multi-environment ("All environments") read-only indicator.
  if (!environmentId || !snapshot) {
    const fleetSnapshots = (multiTargets ?? [])
      .map((target) => getMobileFleetSettingsSnapshot(target))
      .filter((snap): snap is FleetSettingsSnapshot => snap?.fleetConnected === true);
    if (fleetSnapshots.length === 0) return null;

    if (entryKeys.length === 0) {
      return <Text className="px-2 text-xs text-foreground-muted">{gt`This Mac only`}</Text>;
    }

    const hasPendingJoin = fleetSnapshots.some((snap) =>
      entryKeys.some((key) => snap.entries[key]?.status === "pending-join"),
    );
    if (hasPendingJoin) {
      return (
        <Text className="px-2 text-xs font-t3-medium text-warning">{gt`Differs from fleet`}</Text>
      );
    }

    const overriddenCount = fleetSnapshots.filter((snap) =>
      entryKeys.some((key) => snap.entries[key]?.status === "local-override"),
    ).length;
    if (overriddenCount > 0) {
      return (
        <Text className="px-2 text-xs text-foreground-muted">
          {gt`${plural(
            { count: overriddenCount },
            {
              one: part`1 local override`,
              other: part`${{ count: overriddenCount }} local overrides`,
            },
          )}`}
        </Text>
      );
    }

    const anySynced = fleetSnapshots.some((snap) =>
      entryKeys.some((key) => snap.entries[key]?.status === "fleet"),
    );
    if (!anySynced) return null;

    return <Text className="px-2 text-xs text-foreground-muted">{gt`Fleet`}</Text>;
  }

  if (!snapshot.fleetConnected) {
    return null;
  }

  if (entryKeys.length === 0) {
    return <Text className="px-2 text-xs text-foreground-muted">{gt`This Mac only`}</Text>;
  }

  const states = entryKeys
    .map((key) => ({ key, state: snapshot.entries[key] }))
    .filter((item) => item.state !== undefined);
  if (states.length === 0) return null;

  const overriddenKeys = states
    .filter((item) => item.state?.status === "local-override")
    .map((item) => item.key);
  const notApplicable = states.every((item) => item.state?.status === "not-applicable");
  const pendingJoin = states.some((item) => item.state?.status === "pending-join");
  const pendingSync = states.some((item) => item.state?.pendingSync === true);

  if (notApplicable) {
    return (
      <Text className="px-2 text-xs text-foreground-muted">{gt`Not available on this Mac`}</Text>
    );
  }

  if (pendingJoin) {
    return (
      <Text className="px-2 text-xs font-t3-medium text-warning">{gt`Differs from fleet`}</Text>
    );
  }

  if (overriddenKeys.length > 0) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          canWrite
            ? gt`Overridden on this Mac. Tap to follow fleet again.`
            : gt`Overridden on this Mac.`
        }
        disabled={!canWrite || busy}
        className="rounded-full border border-border-subtle bg-subtle px-2.5 py-1 active:opacity-70"
        onPress={() => {
          if (!canWrite || busy) return;
          setBusy(true);
          void Promise.all(
            overriddenKeys.map((entryKey) => actions.reset(environmentId, { entryKey })),
          ).finally(() => setBusy(false));
        }}
      >
        <Text className="text-xs font-t3-medium text-foreground">
          {canWrite ? gt`Local only ×` : gt`Local only`}
        </Text>
      </Pressable>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        pendingSync
          ? gt`Synced with your fleet (saving changes…). Tap to override on this Mac.`
          : gt`Synced with your fleet. Tap to override on this Mac.`
      }
      disabled={!canWrite || busy}
      className="rounded-full px-2.5 py-1 active:opacity-70"
      onPress={() => {
        if (!canWrite || busy) return;
        setBusy(true);
        void Promise.all(
          entryKeys.map((entryKey) =>
            actions.setOverride(environmentId, { entryKey, override: true }),
          ),
        ).finally(() => setBusy(false));
      }}
    >
      <Text className="text-xs text-foreground-muted">
        {pendingSync ? gt`Syncing…` : gt`Override on this Mac`}
      </Text>
    </Pressable>
  );
}
