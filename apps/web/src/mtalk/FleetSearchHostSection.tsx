import { useAtomValue } from "@effect/atom-react";
import { usageCommandError } from "@t3tools/client-runtime/mtalk/usage/detection";
import type {
  EnvironmentId,
  FleetStatusResult,
  MtalkPublishedEnvironment,
} from "@t3tools/contracts";
import { T, Var, part, plural, useGT, useMessages } from "gt-react";
import { CloudOffIcon, LaptopIcon, MoonIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { EnvironmentName } from "../components/EnvironmentName";
import { Badge } from "../components/ui/badge";
import { ITEM_ROW_CLASSNAME } from "../components/settings/itemRows";
import { Button } from "../components/ui/button";
import { requestConfirmDialog } from "../confirmDialog";
import { usePrimaryEnvironmentId } from "../state/environments";
import { type AtomCommandRunner, useAtomCommand } from "../state/use-atom-command";
import type { FleetSearchRoute } from "@t3tools/client-runtime/mtalk/fleet";
import { fleetSearchRouteAtom, mtalkFleetEnvironment, searchHostWriterAtom } from "./fleetState";
import { mtalkRemoteEnvironment } from "./remoteState";

function formatTime(iso: string | null | undefined, never: string): string {
  if (!iso) return never;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

function formatDay(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleDateString();
}

export type FleetSearchHostCommands = {
  readonly fetchStatus: AtomCommandRunner<typeof mtalkFleetEnvironment.statusCommand>;
  readonly fetchProfile: AtomCommandRunner<typeof mtalkRemoteEnvironment.profileStatusCommand>;
  readonly setHost: AtomCommandRunner<typeof mtalkFleetEnvironment.setSearchHost>;
  readonly clearHost: AtomCommandRunner<typeof mtalkFleetEnvironment.clearSearchHost>;
};

/**
 * Settings → Environments: which Mac is the fleet's search host, a way to change or clear it, and
 * what that host has mirrored from each Mac. Only the search host mirrors other Macs.
 */
export function FleetSearchHostSection({ refreshTick }: { readonly refreshTick: number }) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const route = useAtomValue(fleetSearchRouteAtom);
  const writerId = useAtomValue(searchHostWriterAtom);
  const canManage = useAtomValue(
    mtalkFleetEnvironment.setSearchHost.permissionAtom(writerId ?? primaryEnvironmentId),
  );
  const commands: FleetSearchHostCommands = {
    fetchStatus: useAtomCommand(mtalkFleetEnvironment.statusCommand, { reportFailure: false }),
    fetchProfile: useAtomCommand(mtalkRemoteEnvironment.profileStatusCommand, {
      reportFailure: false,
    }),
    setHost: useAtomCommand(mtalkFleetEnvironment.setSearchHost, { reportFailure: false }),
    clearHost: useAtomCommand(mtalkFleetEnvironment.clearSearchHost, { reportFailure: false }),
  };
  if (!primaryEnvironmentId) return null;
  return (
    <FleetSearchHostView
      refreshTick={refreshTick}
      primaryEnvironmentId={primaryEnvironmentId}
      route={route}
      writerId={writerId}
      canManage={canManage}
      commands={commands}
    />
  );
}

export function FleetSearchHostView({
  refreshTick,
  primaryEnvironmentId,
  route,
  writerId,
  canManage,
  commands,
}: {
  readonly refreshTick: number;
  readonly primaryEnvironmentId: EnvironmentId;
  readonly route: FleetSearchRoute;
  readonly writerId: EnvironmentId | null;
  readonly canManage: boolean;
  readonly commands: FleetSearchHostCommands;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { fetchStatus, fetchProfile, setHost, clearHost } = commands;

  const [status, setStatus] = useState<FleetStatusResult | null>(null);
  const [macs, setMacs] = useState<ReadonlyArray<MtalkPublishedEnvironment>>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(0);

  const statusSource = route.environmentId;
  const profileSource = writerId ?? primaryEnvironmentId;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the answering Mac's fleet status and the fleet list over RPC
  useEffect(() => {
    if (!statusSource || refreshTick < 0 || saved < 0) return;
    let cancelled = false;
    void Promise.all([
      fetchStatus({ environmentId: statusSource, input: {} }),
      profileSource ? fetchProfile({ environmentId: profileSource, input: {} }) : null,
    ])
      .then(([nextStatus, profile]) => {
        if (cancelled) return;
        setStatus(nextStatus._tag === "Success" ? nextStatus.value : null);
        if (profile?._tag === "Success") setMacs(profile.value.environments);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [statusSource, profileSource, fetchStatus, fetchProfile, refreshTick, saved]);

  const hostId = route.host?.environmentId ?? null;
  const hostLabel = route.host?.label ?? hostId ?? "";
  const isAutomatic = route.host?.automatic === true;
  const hostDisplayLabel = isAutomatic ? gt`${{ host: hostLabel }} (automatic)` : hostLabel;
  const choose = async (environmentId: EnvironmentId | null, targetLabel = "") => {
    if (!writerId) return;
    // The current host drops everything it mirrored, so leaving it is confirmed first.
    if (hostId !== null) {
      const confirmed =
        (await requestConfirmDialog(
          environmentId === null
            ? gt`Use the automatic search host? If another Mac is chosen, ${{ host: hostLabel }} stops mirroring the other Macs and drops what it mirrored.`
            : gt`Change the search host? ${{ host: hostLabel }} stops mirroring the other Macs and drops what it mirrored. ${{ target: targetLabel }} starts mirroring them from the beginning.`,
          { variant: "default" },
        )) ?? false;
      if (!confirmed) return;
    }
    setBusy(true);
    setError(null);
    const result =
      environmentId === null
        ? await clearHost({ environmentId: writerId, input: undefined })
        : await setHost({ environmentId: writerId, input: { environmentId } });
    setError(usageCommandError(result, messages));
    setBusy(false);
    setSaved((count) => count + 1);
  };

  const peers = status?.peers ?? [];
  const never = gt`never`;
  const showsHostMirror = route.hostStatus === "connected" && status?.isSearchHost === true;

  return (
    <div className={`space-y-3 ${ITEM_ROW_CLASSNAME}`}>
      <div className="space-y-0.5">
        <h3 className="text-sm font-medium text-foreground">
          <T>Search host</T>
        </h3>
        {writerId && canManage ? (
          <p className="text-xs leading-normal text-muted-foreground">
            <T>Choose a Mac that stays awake so you can search threads on sleeping Macs.</T>
          </p>
        ) : null}
      </div>

      <p className="text-xs">
        {route.hostStatus === "none" ? (
          <span className="text-muted-foreground">
            <T>No search host. Fleet search shows only what each Mac has indexed itself.</T>
          </span>
        ) : route.hostStatus === "connected" ? (
          <span className="text-foreground">
            <T>
              <Var>{hostDisplayLabel}</Var> answers fleet search for this device.
            </T>
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-warning">
            <CloudOffIcon className="size-3.5" />
            <T>
              <Var>{hostDisplayLabel}</Var> is not connected from this device. Fleet search shows
              only this Mac&apos;s index until it is.
            </T>
          </span>
        )}
      </p>
      {!writerId ? (
        <p className="text-xs text-muted-foreground">
          <T>Sign in to GitHub on a connected Mac to choose the search host.</T>
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {writerId && canManage && (macs.length > 0 || hostId) ? (
        <div className="space-y-1.5">
          {macs.map((mac) => (
            <div
              key={mac.environmentId}
              className="flex flex-wrap items-center justify-between gap-2 text-xs"
            >
              <EnvironmentName
                environmentId={mac.environmentId}
                label={mac.label}
                alwaysShowWhenSingle={macs.length > 1}
                labelClassName="font-medium text-foreground"
              />
              {mac.environmentId === hostId ? (
                <Badge variant="info" size="sm">
                  {isAutomatic ? <T>Search host (automatic)</T> : <T>Search host</T>}
                </Badge>
              ) : (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void choose(mac.environmentId, mac.label)}
                >
                  <T>Make search host</T>
                </Button>
              )}
            </div>
          ))}
          {hostId && !isAutomatic ? (
            <Button size="xs" variant="outline" disabled={busy} onClick={() => void choose(null)}>
              <T>Use automatic</T>
            </Button>
          ) : null}
        </div>
      ) : null}

      {peers.length > 0 ? (
        <div className="space-y-1.5">
          <div className="text-2xs font-medium text-muted-foreground">
            {showsHostMirror ? (
              <T>
                Mirrored on <Var>{status?.localLabel ?? hostLabel}</Var>
              </T>
            ) : (
              <T>
                Indexed on <Var>{status?.localLabel ?? ""}</Var>
              </T>
            )}
          </div>
          <div className="divide-y divide-border/50">
            {peers.map((peer) => {
              const since = formatDay(peer.oldestItemAt);
              const count = peer.threadCount + peer.itemCount;
              const synced = formatTime(peer.lastSyncedAt, never);
              return (
                <div key={peer.environmentId} className="space-y-0.5 py-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      {peer.isLocal || peer.reachable ? (
                        <LaptopIcon className="size-3.5 text-success" />
                      ) : (
                        <MoonIcon className="size-3.5 text-warning" />
                      )}
                      <EnvironmentName
                        environmentId={peer.environmentId}
                        label={peer.label}
                        alwaysShowWhenSingle={peers.length > 1}
                        labelClassName="font-medium text-foreground"
                      />
                      {peer.environmentId === hostId ? (
                        <Badge variant="info" size="sm">
                          {isAutomatic ? <T>Search host (automatic)</T> : <T>Search host</T>}
                        </Badge>
                      ) : null}
                      {!peer.isLocal && !peer.reachable ? (
                        <Badge variant="warning" size="sm">
                          <T>Asleep · cached</T>
                        </Badge>
                      ) : null}
                    </div>
                    <div className="text-muted-foreground">
                      {since
                        ? gt`${plural(
                            { count },
                            {
                              one: part`${{ count }} row · synced ${{ synced }} · back to ${{ since }}`,
                              other: part`${{ count }} rows · synced ${{ synced }} · back to ${{ since }}`,
                            },
                          )}`
                        : gt`${plural(
                            { count },
                            {
                              one: part`${{ count }} row · synced ${{ synced }}`,
                              other: part`${{ count }} rows · synced ${{ synced }}`,
                            },
                          )}`}
                    </div>
                  </div>
                  {peer.lastError ? (
                    <p className="text-2xs text-destructive">{peer.lastError}</p>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}
