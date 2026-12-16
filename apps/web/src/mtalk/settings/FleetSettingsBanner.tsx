import {
  describeFleetJoinConflict,
  type FleetJoinConflictView,
  type FleetSettingWebTarget,
} from "@t3tools/client-runtime/mtalk/fleetSettings/presentation";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type FleetSettingsResetInput,
  type FleetSettingsResolveJoinInput,
  type FleetSettingsSetOverrideInput,
  type FleetSettingsSnapshot,
} from "@t3tools/contracts";
import { isFleetServerSettingEntryKey } from "@t3tools/shared/mtalk/fleetSettings";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { part, plural, useGT, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  CloudOffIcon,
  GlobeIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useState } from "react";
import { useSettingsScope } from "../../components/settings/SettingsScopeContext";
import { scrollToSettingsTarget } from "../../components/settings/settingsLayout";
import {
  revealSettingsSearchTarget,
  type SettingsPath,
} from "../../components/settings/settingsSearch";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { useEnvironmentsWithScope } from "../../state/session";
import {
  resetFleetSettingOverride,
  resolveFleetSettingsJoin,
  setFleetSettingOverride,
  syncFleetSettingsNow,
  useFleetSettingsSnapshots,
} from "./fleetSettingsStore";

const COLLAPSED_DIFF_LINE_LIMIT = 3;

export interface FleetSettingsBannerItem {
  readonly env: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
  };
  readonly snapshot: FleetSettingsSnapshot;
}

export function FleetSettingsBannerContent({
  items,
  writableIds,
  onJumpToSetting,
  onResolveJoin,
  onResetOverride,
  onSetOverride,
  onSyncNow,
}: {
  readonly items: readonly FleetSettingsBannerItem[];
  readonly writableIds: ReadonlySet<EnvironmentId>;
  readonly onJumpToSetting: (environmentId: EnvironmentId, web: FleetSettingWebTarget) => void;
  readonly onResolveJoin: (
    environmentId: EnvironmentId,
    input: FleetSettingsResolveJoinInput,
  ) => Promise<unknown>;
  readonly onResetOverride: (
    environmentId: EnvironmentId,
    input: FleetSettingsResetInput,
  ) => Promise<unknown>;
  readonly onSetOverride: (
    environmentId: EnvironmentId,
    input: FleetSettingsSetOverrideInput,
  ) => Promise<unknown>;
  readonly onSyncNow: (environmentId: EnvironmentId) => Promise<unknown>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [includeDestructiveByEnv, setIncludeDestructiveByEnv] = useState<Record<string, boolean>>(
    {},
  );
  const [expandedByEnv, setExpandedByEnv] = useState<Record<string, boolean>>({});

  if (items.length === 0) return null;

  return (
    <div data-slot="fleet-settings-banner" className="space-y-2.5 border-b bg-muted/30 px-5 py-3">
      {items.map(({ env, snapshot }) => {
        const canWrite = writableIds.has(env.environmentId);
        const envBusy =
          busyKey !== null &&
          (busyKey === env.environmentId || busyKey.startsWith(`${env.environmentId}:`));
        const hasDestructive = snapshot.joinConflicts.some((c) => c.destructive);
        const onlyDestructive =
          snapshot.joinConflicts.length > 0 && snapshot.joinConflicts.every((c) => c.destructive);
        const includeDestructive = includeDestructiveByEnv[env.environmentId] === true;
        const useFleetBlockedByDestructive = onlyDestructive && !includeDestructive;

        const conflictViews: readonly FleetJoinConflictView[] = snapshot.joinConflicts.map(
          (conflict) =>
            describeFleetJoinConflict(conflict, {
              liveFleetValue: snapshot.entries[conflict.entryKey]?.fleetValue,
              resolve: messages,
            }),
        );
        const totalDiffLines = conflictViews.reduce((sum, view) => sum + view.lines.length, 0);
        const expanded = expandedByEnv[env.environmentId] === true;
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

        const useFleetButton = (
          <Button
            type="button"
            size="xs"
            variant="default"
            disabled={envBusy || useFleetBlockedByDestructive}
            onClick={() => {
              setBusyKey(env.environmentId);
              void onResolveJoin(env.environmentId, {
                choice: "use-fleet",
                includeDestructive,
              }).finally(() => setBusyKey(null));
            }}
          >
            {gt`Use fleet`}
          </Button>
        );

        return (
          <div key={env.environmentId} className="space-y-2 text-xs">
            {snapshot.fleetConnected && snapshot.joinConflicts.length > 0 ? (
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-2">
                    <GlobeIcon aria-hidden className="size-4 shrink-0 text-primary" />
                    <p className="font-medium text-foreground">
                      {gt`${plural(
                        { count: snapshot.joinConflicts.length },
                        {
                          one: part`1 setting on ${{ machine: env.label }} differs from your fleet.`,
                          other: part`${{ count: snapshot.joinConflicts.length }} settings on ${{ machine: env.label }} differ from your fleet.`,
                        },
                      )}`}
                    </p>
                  </div>
                  {canWrite ? (
                    <div className="flex shrink-0 items-center gap-2">
                      {useFleetBlockedByDestructive ? (
                        <SharedTooltipTrigger
                          label={gt`Check the confirmation box below to apply fleet cleanup rules.`}
                          render={<span className="inline-flex">{useFleetButton}</span>}
                        />
                      ) : (
                        useFleetButton
                      )}
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={envBusy}
                        onClick={() => {
                          setBusyKey(env.environmentId);
                          void onResolveJoin(env.environmentId, {
                            choice: "keep-local",
                          }).finally(() => setBusyKey(null));
                        }}
                      >
                        {gt`Keep this Mac's as overrides`}
                      </Button>
                    </div>
                  ) : null}
                </div>

                <div data-slot="fleet-settings-conflict-list" className="space-y-1 ps-6">
                  {visibleRows.map(({ conflict, line, isFirstLineOfConflict }) => {
                    const entryKey = isFleetServerSettingEntryKey(conflict.entryKey)
                      ? conflict.entryKey
                      : null;
                    const rowUseFleetDisabled =
                      envBusy || (conflict.destructive && !includeDestructive);

                    return (
                      <div
                        key={line.id}
                        data-slot="fleet-settings-conflict-row"
                        className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1"
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                          {line.web ? (
                            <button
                              type="button"
                              className="cursor-pointer text-left font-medium text-foreground underline-offset-2 hover:underline"
                              onClick={() => onJumpToSetting(env.environmentId, line.web!)}
                            >
                              {line.label}
                            </button>
                          ) : (
                            <span className="font-medium text-foreground">{line.label}</span>
                          )}
                          <span className="inline-flex flex-wrap items-center gap-1.5">
                            <span className="inline-flex items-center gap-1 rounded border border-warning/30 bg-warning/10 px-1.5 py-0.5 text-2xs">
                              <span className="text-muted-foreground">{gt`This Mac`}</span>
                              <span className="font-medium text-foreground">
                                {line.localDisplay}
                              </span>
                            </span>
                            <ArrowRightIcon
                              aria-hidden
                              className="size-3 shrink-0 text-muted-foreground"
                            />
                            <span className="inline-flex items-center gap-1 rounded border border-primary/25 bg-primary/10 px-1.5 py-0.5 text-2xs">
                              <span className="text-muted-foreground">{gt`Fleet`}</span>
                              <span className="font-medium text-foreground">
                                {line.fleetDisplay}
                              </span>
                            </span>
                          </span>
                        </div>

                        {showPerSettingActions && isFirstLineOfConflict && entryKey !== null ? (
                          <div className="flex shrink-0 items-center gap-1">
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={rowUseFleetDisabled}
                              onClick={() => {
                                setBusyKey(`${env.environmentId}:${entryKey}`);
                                void onResetOverride(env.environmentId, {
                                  entryKey,
                                }).finally(() => setBusyKey(null));
                              }}
                            >
                              {gt`Use fleet`}
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={envBusy}
                              onClick={() => {
                                setBusyKey(`${env.environmentId}:${entryKey}`);
                                void onSetOverride(env.environmentId, {
                                  entryKey,
                                  override: true,
                                }).finally(() => setBusyKey(null));
                              }}
                            >
                              {gt`Keep local`}
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}

                  {totalDiffLines > COLLAPSED_DIFF_LINE_LIMIT ? (
                    <button
                      type="button"
                      className="cursor-pointer text-2xs font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                      onClick={() =>
                        setExpandedByEnv((prev) => ({
                          ...prev,
                          [env.environmentId]: !expanded,
                        }))
                      }
                    >
                      {hasHiddenLines
                        ? gt`${plural(
                            { count: hiddenLineCount },
                            {
                              one: part`Show 1 more change`,
                              other: part`Show ${{ count: hiddenLineCount }} more changes`,
                            },
                          )}`
                        : gt`Show fewer`}
                    </button>
                  ) : null}

                  {hasDestructive ? (
                    <label className="flex items-center gap-1.5 pt-0.5 text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={includeDestructive}
                        disabled={!canWrite || envBusy}
                        onChange={(event) =>
                          setIncludeDestructiveByEnv((prev) => ({
                            ...prev,
                            [env.environmentId]: event.target.checked,
                          }))
                        }
                      />
                      <span>
                        {onlyDestructive
                          ? gt`Confirm applying fleet automatic worktree/storage cleanup rules`
                          : gt`Also apply fleet automatic worktree/storage cleanup rules`}
                      </span>
                    </label>
                  ) : null}
                </div>
              </div>
            ) : null}

            {snapshot.pausedReason ? (
              <div className="flex items-center justify-between gap-3 text-warning">
                <span className="flex items-center gap-2">
                  <AlertTriangleIcon aria-hidden className="size-3.5 shrink-0" />
                  <span>
                    {env.label}: {snapshot.pausedReason}
                  </span>
                </span>
                {canWrite && snapshot.fleetConnected ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={envBusy}
                    onClick={() => {
                      setBusyKey(env.environmentId);
                      void onSyncNow(env.environmentId).finally(() => setBusyKey(null));
                    }}
                  >
                    <RefreshCwIcon aria-hidden className="size-3" />
                    {gt`Retry`}
                  </Button>
                ) : null}
              </div>
            ) : null}

            {snapshot.fleetConnected && snapshot.lastError ? (
              <div className="flex items-center justify-between gap-3 text-muted-foreground">
                <span className="flex items-center gap-2">
                  <CloudOffIcon aria-hidden className="size-3.5 shrink-0" />
                  <span>
                    {snapshot.pendingPushCount > 0
                      ? gt`${{ machine: env.label }}: Saved locally; waiting to sync to fleet (${{ error: snapshot.lastError }}).`
                      : gt`${{ machine: env.label }}: Fleet settings sync issue (${{ error: snapshot.lastError }}).`}
                  </span>
                </span>
                {canWrite ? (
                  <div className="flex shrink-0 items-center gap-1.5">
                    {snapshot.overrideKeys.some((key) => key !== "cleanup") ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={envBusy}
                        onClick={() => {
                          setBusyKey(env.environmentId);
                          void onResetOverride(env.environmentId, {}).finally(() =>
                            setBusyKey(null),
                          );
                        }}
                      >
                        {gt`Follow fleet for all`}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={envBusy}
                      onClick={() => {
                        setBusyKey(env.environmentId);
                        void onSyncNow(env.environmentId).finally(() => setBusyKey(null));
                      }}
                    >
                      <RefreshCwIcon aria-hidden className="size-3" />
                      {gt`Sync now`}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export function FleetSettingsBanner() {
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const currentHash = useLocation({ select: (location) => location.hash });
  const { connectedEnvironments } = useSettingsScope();
  const environmentIds = connectedEnvironments.map((env) => env.environmentId);
  const snapshots = useFleetSettingsSnapshots(environmentIds);
  const writableIds = useEnvironmentsWithScope(connectedEnvironments, AuthSettingsWriteScope);

  const items: FleetSettingsBannerItem[] = connectedEnvironments.flatMap((env) => {
    const snapshot = snapshots.get(env.environmentId);
    if (!snapshot || snapshot.devServerBlocked) return [];
    const hasPaused = snapshot.pausedReason !== null;
    const hasConnectedBanner =
      snapshot.fleetConnected && (snapshot.joinConflicts.length > 0 || snapshot.lastError !== null);
    if (!hasPaused && !hasConnectedBanner) return [];
    return [{ env, snapshot }];
  });

  if (items.length === 0) return null;

  const jumpToSetting = (environmentId: EnvironmentId, web: FleetSettingWebTarget) => {
    const targetId = web.targetId;
    if (targetId) {
      revealSettingsSearchTarget(targetId);
      if (pathname === web.path && currentHash.replace(/^#/, "") === targetId) {
        scrollToSettingsTarget(targetId);
        return;
      }
    }
    void navigate({
      to: web.path as SettingsPath,
      search: {
        machine: environmentId,
        project: undefined,
        checkout: undefined,
      },
      hash: targetId ?? "",
      replace: true,
      hashScrollIntoView: false,
      state: { settingsTargetHighlight: true },
    });
  };

  return (
    <FleetSettingsBannerContent
      items={items}
      writableIds={writableIds}
      onJumpToSetting={jumpToSetting}
      onResolveJoin={resolveFleetSettingsJoin}
      onResetOverride={resetFleetSettingOverride}
      onSetOverride={setFleetSettingOverride}
      onSyncNow={syncFleetSettingsNow}
    />
  );
}
