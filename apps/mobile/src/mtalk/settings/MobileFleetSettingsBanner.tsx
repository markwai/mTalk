import {
  describeFleetJoinConflict,
  type FleetJoinConflictView,
} from "@t3tools/client-runtime/mtalk/fleetSettings/presentation";
import { isFleetServerSettingEntryKey } from "@t3tools/shared/mtalk/fleetSettings";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import type { SettingsTarget } from "../../features/settings/settings-environment-filter";
import {
  getMobileFleetSettingsSnapshot,
  useMobileFleetSettingsActions,
} from "./fleetSettingsStore";

const COLLAPSED_DIFF_LINE_LIMIT = 3;

export function MobileFleetSettingsBanner({
  targets,
  writableIds,
}: {
  readonly targets: readonly SettingsTarget[];
  readonly writableIds: ReadonlySet<string>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const actions = useMobileFleetSettingsActions();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [includeDestructiveByEnv, setIncludeDestructiveByEnv] = useState<Record<string, boolean>>(
    {},
  );
  const [expandedByEnv, setExpandedByEnv] = useState<Record<string, boolean>>({});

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
        const envBusy =
          busyKey !== null &&
          (busyKey === target.environmentId || busyKey.startsWith(`${target.environmentId}:`));
        const hasDestructive = snapshot.joinConflicts.some((c) => c.destructive);
        const onlyDestructive =
          snapshot.joinConflicts.length > 0 && snapshot.joinConflicts.every((c) => c.destructive);
        const includeDestructive = includeDestructiveByEnv[target.environmentId] === true;
        const useFleetBlockedByDestructive = onlyDestructive && !includeDestructive;

        const conflictViews: readonly FleetJoinConflictView[] = snapshot.joinConflicts.map(
          (conflict) =>
            describeFleetJoinConflict(conflict, {
              liveFleetValue: snapshot.entries[conflict.entryKey]?.fleetValue,
              resolve: messages,
            }),
        );
        const totalDiffLines = conflictViews.reduce((sum, view) => sum + view.lines.length, 0);
        const expanded = expandedByEnv[target.environmentId] === true;
        const hasHiddenLines = !expanded && totalDiffLines > COLLAPSED_DIFF_LINE_LIMIT;
        const hiddenLineCount = Math.max(0, totalDiffLines - COLLAPSED_DIFF_LINE_LIMIT);
        const showPerSettingActions = canWrite && conflictViews.length > 1;

        const visibleRows: Array<{
          readonly conflict: FleetJoinConflictView;
          readonly line: FleetJoinConflictView["lines"][number];
          readonly isFirstLineOfConflict: boolean;
        }> = [];
        for (const conflict of conflictViews) {
          for (let index = 0; index < conflict.lines.length; index += 1) {
            if (!expanded && visibleRows.length >= COLLAPSED_DIFF_LINE_LIMIT) break;
            const line = conflict.lines[index];
            if (!line) continue;
            visibleRows.push({
              conflict,
              line,
              isFirstLineOfConflict: index === 0,
            });
          }
          if (!expanded && visibleRows.length >= COLLAPSED_DIFF_LINE_LIMIT) break;
        }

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

                <View className="gap-1.5">
                  {visibleRows.map(({ conflict, line, isFirstLineOfConflict }) => {
                    const entryKey = isFleetServerSettingEntryKey(conflict.entryKey)
                      ? conflict.entryKey
                      : null;
                    const rowUseFleetDisabled =
                      envBusy || (conflict.destructive && !includeDestructive);

                    return (
                      <View key={line.id} className="gap-1">
                        <Text className="text-xs font-t3-medium text-foreground">{line.label}</Text>
                        <View className="flex-row flex-wrap items-center gap-1.5">
                          <View className="flex-row items-center gap-1 rounded border border-border-subtle bg-subtle px-1.5 py-0.5">
                            <Text className="text-xs text-foreground-muted">{gt`This Mac`}</Text>
                            <Text className="text-xs font-t3-medium text-foreground">
                              {line.localDisplay}
                            </Text>
                          </View>
                          <Text className="text-xs text-foreground-muted">→</Text>
                          <View className="flex-row items-center gap-1 rounded border border-border-subtle bg-subtle px-1.5 py-0.5">
                            <Text className="text-xs text-foreground-muted">{gt`Fleet`}</Text>
                            <Text className="text-xs font-t3-medium text-foreground">
                              {line.fleetDisplay}
                            </Text>
                          </View>
                        </View>
                        {showPerSettingActions && isFirstLineOfConflict && entryKey !== null ? (
                          <View className="flex-row flex-wrap gap-2 pt-0.5">
                            <Button
                              label={gt`Use fleet`}
                              tone="text"
                              disabled={rowUseFleetDisabled}
                              onPress={() => {
                                setBusyKey(`${target.environmentId}:${entryKey}`);
                                void actions
                                  .reset(target.environmentId, { entryKey })
                                  .finally(() => setBusyKey(null));
                              }}
                            />
                            <Button
                              label={gt`Keep local`}
                              tone="text"
                              disabled={envBusy}
                              onPress={() => {
                                setBusyKey(`${target.environmentId}:${entryKey}`);
                                void actions
                                  .setOverride(target.environmentId, { entryKey, override: true })
                                  .finally(() => setBusyKey(null));
                              }}
                            />
                          </View>
                        ) : null}
                      </View>
                    );
                  })}

                  {totalDiffLines > COLLAPSED_DIFF_LINE_LIMIT ? (
                    <Pressable
                      accessibilityRole="button"
                      className="self-start py-0.5 active:opacity-70"
                      onPress={() =>
                        setExpandedByEnv((prev) => ({
                          ...prev,
                          [target.environmentId]: !expanded,
                        }))
                      }
                    >
                      <Text className="text-xs font-t3-medium text-foreground-muted">
                        {hasHiddenLines
                          ? gt`${plural(
                              { count: hiddenLineCount },
                              {
                                one: part`Show 1 more change`,
                                other: part`Show ${{ count: hiddenLineCount }} more changes`,
                              },
                            )}`
                          : gt`Show fewer`}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>

                {hasDestructive ? (
                  <Pressable
                    accessibilityRole="checkbox"
                    accessibilityState={{
                      checked: includeDestructive,
                      disabled: !canWrite || envBusy,
                    }}
                    accessibilityLabel={
                      onlyDestructive
                        ? gt`Confirm applying fleet automatic cleanup rules`
                        : gt`Also apply fleet automatic cleanup rules`
                    }
                    disabled={!canWrite || envBusy}
                    className="flex-row items-center justify-between gap-2 py-1 active:opacity-70"
                    onPress={() =>
                      setIncludeDestructiveByEnv((prev) => ({
                        ...prev,
                        [target.environmentId]: !includeDestructive,
                      }))
                    }
                  >
                    <Text className="flex-1 text-xs text-foreground-muted">
                      {onlyDestructive
                        ? gt`Confirm applying fleet automatic cleanup rules`
                        : gt`Also apply fleet automatic cleanup rules`}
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
                      disabled={envBusy || useFleetBlockedByDestructive}
                      onPress={() => {
                        setBusyKey(target.environmentId);
                        void actions
                          .resolveJoin(target.environmentId, {
                            choice: "use-fleet",
                            includeDestructive,
                          })
                          .finally(() => setBusyKey(null));
                      }}
                    />
                    <Button
                      label={gt`Keep local`}
                      tone="secondary"
                      disabled={envBusy}
                      onPress={() => {
                        setBusyKey(target.environmentId);
                        void actions
                          .resolveJoin(target.environmentId, {
                            choice: "keep-local",
                          })
                          .finally(() => setBusyKey(null));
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
                    disabled={envBusy}
                    onPress={() => {
                      setBusyKey(target.environmentId);
                      void actions.syncNow(target.environmentId).finally(() => setBusyKey(null));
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
                    disabled={envBusy}
                    onPress={() => {
                      setBusyKey(target.environmentId);
                      void actions.syncNow(target.environmentId).finally(() => setBusyKey(null));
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
                    disabled={envBusy}
                    onPress={() => {
                      setBusyKey(target.environmentId);
                      void actions.reset(target.environmentId, {}).finally(() => setBusyKey(null));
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
