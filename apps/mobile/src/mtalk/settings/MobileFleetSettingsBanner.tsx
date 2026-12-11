import { part, plural, useGT } from "gt-react-native";
import { useState } from "react";
import { Switch, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import type { SettingsTarget } from "../../features/settings/settings-environment-filter";
import {
  resetMobileFleetSettingOverride,
  resolveMobileFleetSettingsJoin,
  syncMobileFleetSettingsNow,
  useMobileFleetSettingsSnapshots,
} from "./fleetSettingsStore";

export function MobileFleetSettingsBanner({
  targets,
  writableIds,
}: {
  readonly targets: readonly SettingsTarget[];
  readonly writableIds: ReadonlySet<string>;
}) {
  const gt = useGT();
  const snapshots = useMobileFleetSettingsSnapshots(targets);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [includeDestructiveByEnv, setIncludeDestructiveByEnv] = useState<Record<string, boolean>>(
    {},
  );

  const items = targets.flatMap((target) => {
    const snapshot = snapshots.get(target.environmentId);
    if (!snapshot || !snapshot.fleetConnected || snapshot.devServerBlocked) return [];
    const show =
      snapshot.joinConflicts.length > 0 ||
      snapshot.pausedReason !== null ||
      snapshot.lastError !== null ||
      snapshot.overrideKeys.length > 0;
    return show ? [{ target, snapshot }] : [];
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
            {snapshot.joinConflicts.length > 0 ? (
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
                  <View className="flex-row items-center justify-between gap-2">
                    <Text className="flex-1 text-xs text-foreground-muted">
                      {gt`Also apply fleet automatic cleanup rules`}
                    </Text>
                    <Switch
                      value={includeDestructive}
                      disabled={!canWrite || busy}
                      onValueChange={(value) =>
                        setIncludeDestructiveByEnv((prev) => ({
                          ...prev,
                          [target.environmentId]: value,
                        }))
                      }
                    />
                  </View>
                ) : null}
                {canWrite ? (
                  <View className="flex-row flex-wrap gap-2">
                    <Button
                      label={gt`Use fleet`}
                      tone="primary"
                      disabled={busy}
                      onPress={() => {
                        setBusyId(target.environmentId);
                        void resolveMobileFleetSettingsJoin(target.environmentId, {
                          choice: "use-fleet",
                          includeDestructive,
                        }).finally(() => setBusyId(null));
                      }}
                    />
                    <Button
                      label={gt`Keep local`}
                      tone="secondary"
                      disabled={busy}
                      onPress={() => {
                        setBusyId(target.environmentId);
                        void resolveMobileFleetSettingsJoin(target.environmentId, {
                          choice: "keep-local",
                        }).finally(() => setBusyId(null));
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
                <Button
                  label={gt`Retry sync`}
                  tone="secondary"
                  disabled={busy}
                  onPress={() => {
                    setBusyId(target.environmentId);
                    void syncMobileFleetSettingsNow(target.environmentId).finally(() =>
                      setBusyId(null),
                    );
                  }}
                />
              </View>
            ) : null}

            {snapshot.lastError ? (
              <View className="gap-2">
                <Text className="text-xs text-foreground-muted">
                  {snapshot.pendingPushCount > 0
                    ? gt`${{ machine: target.label }}: Saved locally; waiting to sync (${{ error: snapshot.lastError }}).`
                    : gt`${{ machine: target.label }}: Fleet settings sync issue (${{ error: snapshot.lastError }}).`}
                </Text>
                <Button
                  label={gt`Sync now`}
                  tone="secondary"
                  disabled={busy}
                  onPress={() => {
                    setBusyId(target.environmentId);
                    void syncMobileFleetSettingsNow(target.environmentId).finally(() =>
                      setBusyId(null),
                    );
                  }}
                />
              </View>
            ) : null}

            {snapshot.overrideKeys.length > 0 ? (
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
                {canWrite ? (
                  <Button
                    label={gt`Follow fleet`}
                    tone="text"
                    disabled={busy}
                    onPress={() => {
                      setBusyId(target.environmentId);
                      void resetMobileFleetSettingOverride(target.environmentId, {}).finally(() =>
                        setBusyId(null),
                      );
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
