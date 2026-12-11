import { part, plural, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import type { SettingsTarget } from "../../features/settings/settings-environment-filter";
import {
  getMobileFleetSettingsSnapshot,
  useMobileFleetSettingsActions,
} from "./fleetSettingsStore";

export function MobileFleetSettingsBanner({
  targets,
  writableIds,
}: {
  readonly targets: readonly SettingsTarget[];
  readonly writableIds: ReadonlySet<string>;
}) {
  const gt = useGT();
  const actions = useMobileFleetSettingsActions();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [includeDestructiveByEnv, setIncludeDestructiveByEnv] = useState<Record<string, boolean>>(
    {},
  );

  const items = targets.flatMap((target) => {
    const snapshot = getMobileFleetSettingsSnapshot(target);
    if (!snapshot || snapshot.devServerBlocked) return [];
    const hasPaused = snapshot.pausedReason !== null;
    const hasConnectedBanner =
      snapshot.fleetConnected &&
      (snapshot.joinConflicts.length > 0 ||
        snapshot.lastError !== null ||
        snapshot.overrideKeys.length > 0);
    return hasPaused || hasConnectedBanner ? [{ target, snapshot }] : [];
  });

  if (items.length === 0) return null;

  return (
    <View className="gap-3">
      {items.map(({ target, snapshot }) => {
        const canWrite = writableIds.has(target.environmentId);
        const busy = busyId === target.environmentId;
        const hasDestructive = snapshot.joinConflicts.some((c) => c.destructive);
        const includeDestructive = includeDestructiveByEnv[target.environmentId] === true;

        return (
          <View
            key={target.environmentId}
            className="gap-2.5 rounded-xl border border-border-subtle bg-grouped-card p-3.5"
          >
            {snapshot.fleetConnected && snapshot.joinConflicts.length > 0 ? (
              <View className="gap-2">
                <Text className="text-sm font-t3-medium text-foreground">
                  {gt`${plural(
                    { count: snapshot.joinConflicts.length },
                    {
                      one: part`1 setting on ${{ machine: target.label }} differs from your fleet.`,
                      other: part`${{ count: snapshot.joinConflicts.length }} settings on ${{ machine: target.label }} differ from your fleet.`,
                    },
                  )}`}
                </Text>
                {hasDestructive ? (
                  <Pressable
                    accessibilityRole="checkbox"
                    accessibilityState={{
                      checked: includeDestructive,
                      disabled: !canWrite || busy,
                    }}
                    accessibilityLabel={gt`Also apply fleet automatic cleanup rules`}
                    disabled={!canWrite || busy}
                    className="flex-row items-center justify-between gap-2 py-1 active:opacity-70"
                    onPress={() =>
                      setIncludeDestructiveByEnv((prev) => ({
                        ...prev,
                        [target.environmentId]: !includeDestructive,
                      }))
                    }
                  >
                    <Text className="flex-1 text-xs text-foreground-muted">
                      {gt`Also apply fleet automatic cleanup rules`}
                    </Text>
                    <Text className="text-xs font-t3-medium text-foreground">
                      {includeDestructive ? gt`Included` : gt`Skip`}
                    </Text>
                  </Pressable>
                ) : null}
                {canWrite ? (
                  <View className="flex-row flex-wrap gap-2">
                    <Button
                      label={gt`Use fleet`}
                      tone="primary"
                      disabled={busy}
                      onPress={() => {
                        setBusyId(target.environmentId);
                        void actions
                          .resolveJoin(target.environmentId, {
                            choice: "use-fleet",
                            includeDestructive,
                          })
                          .finally(() => setBusyId(null));
                      }}
                    />
                    <Button
                      label={gt`Keep local`}
                      tone="secondary"
                      disabled={busy}
                      onPress={() => {
                        setBusyId(target.environmentId);
                        void actions
                          .resolveJoin(target.environmentId, {
                            choice: "keep-local",
                          })
                          .finally(() => setBusyId(null));
                      }}
                    />
                  </View>
                ) : null}
              </View>
            ) : null}

            {snapshot.pausedReason ? (
              <View className="gap-2">
                <Text className="text-xs text-warning">
                  {target.label}: {snapshot.pausedReason}
                </Text>
                {canWrite && snapshot.fleetConnected ? (
                  <Button
                    label={gt`Retry sync`}
                    tone="secondary"
                    disabled={busy}
                    onPress={() => {
                      setBusyId(target.environmentId);
                      void actions.syncNow(target.environmentId).finally(() => setBusyId(null));
                    }}
                  />
                ) : null}
              </View>
            ) : null}

            {snapshot.fleetConnected && snapshot.lastError ? (
              <View className="gap-2">
                <Text className="text-xs text-foreground-muted">
                  {snapshot.pendingPushCount > 0
                    ? gt`${{ machine: target.label }}: Saved locally; waiting to sync (${{ error: snapshot.lastError }}).`
                    : gt`${{ machine: target.label }}: Fleet settings sync issue (${{ error: snapshot.lastError }}).`}
                </Text>
                {canWrite ? (
                  <Button
                    label={gt`Sync now`}
                    tone="secondary"
                    disabled={busy}
                    onPress={() => {
                      setBusyId(target.environmentId);
                      void actions.syncNow(target.environmentId).finally(() => setBusyId(null));
                    }}
                  />
                ) : null}
              </View>
            ) : null}

            {snapshot.fleetConnected && snapshot.overrideKeys.length > 0 ? (
              <View className="flex-row items-center justify-between gap-2">
                <Text className="flex-1 text-xs text-foreground-muted">
                  {gt`${plural(
                    { count: snapshot.overrideKeys.length },
                    {
                      one: part`1 Local only override on ${{ machine: target.label }}`,
                      other: part`${{ count: snapshot.overrideKeys.length }} Local only overrides on ${{ machine: target.label }}`,
                    },
                  )}`}
                </Text>
                {canWrite && snapshot.overrideKeys.some((key) => key !== "cleanup") ? (
                  <Button
                    label={gt`Follow fleet`}
                    tone="text"
                    disabled={busy}
                    onPress={() => {
                      setBusyId(target.environmentId);
                      void actions.reset(target.environmentId, {}).finally(() => setBusyId(null));
                    }}
                  />
                ) : null}
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}
