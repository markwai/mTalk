import { AuthSettingsWriteScope } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react";
import { AlertTriangleIcon, CloudOffIcon, GlobeIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";
import { useSettingsScope } from "../../components/settings/SettingsScopeContext";
import { Button } from "../../components/ui/button";
import { useEnvironmentsWithScope } from "../../state/session";
import {
  resetFleetSettingOverride,
  resolveFleetSettingsJoin,
  syncFleetSettingsNow,
  useFleetSettingsSnapshots,
} from "./fleetSettingsStore";

export function FleetSettingsBanner() {
  const gt = useGT();
  const { connectedEnvironments } = useSettingsScope();
  const environmentIds = connectedEnvironments.map((env) => env.environmentId);
  const snapshots = useFleetSettingsSnapshots(environmentIds);
  const writableIds = useEnvironmentsWithScope(connectedEnvironments, AuthSettingsWriteScope);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [includeDestructiveByEnv, setIncludeDestructiveByEnv] = useState<Record<string, boolean>>(
    {},
  );

  const items = connectedEnvironments.flatMap((env) => {
    const snapshot = snapshots.get(env.environmentId);
    if (!snapshot || snapshot.devServerBlocked) return [];
    const hasPaused = snapshot.pausedReason !== null;
    const hasConnectedBanner =
      snapshot.fleetConnected && (snapshot.joinConflicts.length > 0 || snapshot.lastError !== null);
    if (!hasPaused && !hasConnectedBanner) return [];
    return [{ env, snapshot }];
  });

  if (items.length === 0) return null;

  return (
    <div data-slot="fleet-settings-banner" className="space-y-2 border-b bg-muted/30 px-5 py-3">
      {items.map(({ env, snapshot }) => {
        const canWrite = writableIds.has(env.environmentId);
        const busy = busyId === env.environmentId;
        const hasDestructive = snapshot.joinConflicts.some((c) => c.destructive);
        const includeDestructive = includeDestructiveByEnv[env.environmentId] === true;

        return (
          <div key={env.environmentId} className="space-y-2 text-xs">
            {snapshot.fleetConnected && snapshot.joinConflicts.length > 0 ? (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 items-start gap-2">
                  <GlobeIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />
                  <div className="space-y-1">
                    <p className="font-medium text-foreground">
                      {gt`${plural(
                        { count: snapshot.joinConflicts.length },
                        {
                          one: part`1 setting on ${{ machine: env.label }} differs from your fleet.`,
                          other: part`${{ count: snapshot.joinConflicts.length }} settings on ${{ machine: env.label }} differ from your fleet.`,
                        },
                      )}`}
                    </p>
                    {hasDestructive ? (
                      <label className="flex items-center gap-1.5 text-muted-foreground">
                        <input
                          type="checkbox"
                          checked={includeDestructive}
                          disabled={!canWrite || busy}
                          onChange={(event) =>
                            setIncludeDestructiveByEnv((prev) => ({
                              ...prev,
                              [env.environmentId]: event.target.checked,
                            }))
                          }
                        />
                        <span>{gt`Also apply fleet automatic worktree/storage cleanup rules`}</span>
                      </label>
                    ) : null}
                  </div>
                </div>
                {canWrite ? (
                  <div className="flex shrink-0 items-center gap-2">
                    <Button
                      type="button"
                      size="xs"
                      variant="default"
                      disabled={busy}
                      onClick={() => {
                        setBusyId(env.environmentId);
                        void resolveFleetSettingsJoin(env.environmentId, {
                          choice: "use-fleet",
                          includeDestructive,
                        }).finally(() => setBusyId(null));
                      }}
                    >
                      {gt`Use fleet`}
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        setBusyId(env.environmentId);
                        void resolveFleetSettingsJoin(env.environmentId, {
                          choice: "keep-local",
                        }).finally(() => setBusyId(null));
                      }}
                    >
                      {gt`Keep this Mac's as overrides`}
                    </Button>
                  </div>
                ) : null}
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
                    disabled={busy}
                    onClick={() => {
                      setBusyId(env.environmentId);
                      void syncFleetSettingsNow(env.environmentId).finally(() => setBusyId(null));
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
                        disabled={busy}
                        onClick={() => {
                          setBusyId(env.environmentId);
                          void resetFleetSettingOverride(env.environmentId, {}).finally(() =>
                            setBusyId(null),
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
                      disabled={busy}
                      onClick={() => {
                        setBusyId(env.environmentId);
                        void syncFleetSettingsNow(env.environmentId).finally(() => setBusyId(null));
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
