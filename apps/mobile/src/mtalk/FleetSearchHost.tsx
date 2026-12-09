import { useAtomValue } from "@effect/atom-react";
import { fleetSearchRoute } from "@t3tools/client-runtime/mtalk/fleet";
import { usageCommandError } from "@t3tools/client-runtime/mtalk/usage/detection";
import type { EnvironmentId, FleetStatusResult } from "@t3tools/contracts";
import { T, Var, part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../components/ui/AppText";
import { Button } from "../components/ui/Button";
import { confirm } from "../components/ui/Dialog";
import { environmentPresentations } from "../state/presentation";
import { useAtomCommand } from "../state/use-atom-command";
import { mtalkFleetEnvironment, searchHostWriterAtom } from "./fleetState";

function formatWhen(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleString();
}

function formatDay(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleDateString();
}

function useSearchHostCommand() {
  const messages = useMessages();
  const writerId = useAtomValue(searchHostWriterAtom);
  const setHost = useAtomCommand(mtalkFleetEnvironment.setSearchHost, { reportFailure: false });
  const clearHost = useAtomCommand(mtalkFleetEnvironment.clearSearchHost, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const choose = async (environmentId: EnvironmentId | null) => {
    if (!writerId) return;
    setBusy(true);
    setError(null);
    const result =
      environmentId === null
        ? await clearHost({ environmentId: writerId, input: undefined })
        : await setHost({ environmentId: writerId, input: { environmentId } });
    setError(usageCommandError(result, messages));
    setBusy(false);
  };
  return { writerId, busy, error, choose };
}

/** A fleet Mac's row: marks the search host and offers to make this Mac the host. */
export function FleetSearchHostToggle({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const route = fleetSearchRoute(presentations, null);
  const { writerId, busy, error, choose } = useSearchHostCommand();
  const canManage = useAtomValue(
    mtalkFleetEnvironment.setSearchHost.permissionAtom(writerId ?? environmentId),
  );
  if (route.host?.environmentId === environmentId) {
    return (
      <View className="self-start rounded-full border border-border-subtle px-2 py-1">
        <Text className="text-xs text-foreground-muted">
          {route.host.automatic ? <T>Search host (automatic)</T> : <T>Search host</T>}
        </Text>
      </View>
    );
  }
  if (!writerId || !canManage) return null;
  const current = route.host;
  const makeHost = () => {
    if (!current) {
      void choose(environmentId);
      return;
    }
    // The old host drops what it mirrored, so switching away is confirmed first.
    confirm({
      title: gt`Change the search host?`,
      message: gt`${{ host: current.label ?? current.environmentId ?? "" }} stops mirroring the other Macs and drops what it mirrored. ${{ target: label }} starts mirroring them from the beginning.`,
      confirmText: gt`Make search host`,
      onConfirm: () => void choose(environmentId),
    });
  };
  return (
    <View className="gap-2">
      <Button size="compact" disabled={busy} onPress={makeHost} label={gt`Make search host`} />
      {error ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </View>
  );
}

/** Which Mac answers fleet search for this device, what it has mirrored, and a way to clear it. */
export function FleetSearchHostSummary() {
  const gt = useGT();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const route = fleetSearchRoute(presentations, null);
  const { writerId, busy, error, choose } = useSearchHostCommand();
  const canManage = useAtomValue(
    mtalkFleetEnvironment.clearSearchHost.permissionAtom(writerId ?? route.environmentId),
  );
  const fetchStatus = useAtomCommand(mtalkFleetEnvironment.statusCommand, { reportFailure: false });
  const [status, setStatus] = useState<{
    readonly environmentId: EnvironmentId;
    readonly value: FleetStatusResult | null;
  } | null>(null);
  const source = route.hostStatus === "connected" ? route.environmentId : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the search host's mirror status over RPC
  useEffect(() => {
    if (!source) return;
    let cancelled = false;
    void fetchStatus({ environmentId: source, input: {} })
      .then((result) => {
        if (cancelled) return;
        setStatus({
          environmentId: source,
          value: result._tag === "Success" ? result.value : null,
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [source, fetchStatus]);

  if (!route.host) return null;
  const hostLabel = route.host.label ?? route.host.environmentId ?? "";
  const isAutomatic = route.host.automatic === true;
  const hostDisplayLabel = isAutomatic ? gt`${{ host: hostLabel }} (automatic)` : hostLabel;
  // A status read from the previous host never describes the current one.
  const current = source !== null && status?.environmentId === source ? status.value : null;
  const peers = current?.isSearchHost ? current.peers.filter((peer) => !peer.isLocal) : [];
  const resetToAutomatic = () =>
    confirm({
      title: gt`Use automatic search host?`,
      message: gt`If another Mac is chosen automatically, ${{ host: hostLabel }} stops mirroring the other Macs and drops what it mirrored.`,
      confirmText: gt`Use automatic`,
      onConfirm: () => void choose(null),
    });
  return (
    <View className="gap-2 rounded-2xl bg-subtle p-3">
      <Text className="text-sm font-t3-medium text-foreground">
        <T>
          Search host: <Var>{hostDisplayLabel}</Var>
        </T>
      </Text>
      <Text
        className={
          route.hostStatus === "connected"
            ? "text-xs text-foreground-muted"
            : "text-xs text-warning-foreground"
        }
      >
        {route.hostStatus === "connected" ? (
          <T>Fleet search, including asleep Macs, goes through this Mac.</T>
        ) : (
          <T>Not connected from this device. Fleet search shows only what the connected Mac has.</T>
        )}
      </Text>
      {peers.map((peer) => {
        const count = peer.threadCount + peer.itemCount;
        const synced = formatWhen(peer.lastSyncedAt);
        const since = formatDay(peer.oldestItemAt);
        return (
          <View key={peer.environmentId} className="gap-0.5">
            <Text className="text-xs text-foreground">
              {peer.reachable
                ? gt`${plural(
                    { count },
                    {
                      one: part`${{ mac: peer.label }}: ${{ count }} row · awake`,
                      other: part`${{ mac: peer.label }}: ${{ count }} rows · awake`,
                    },
                  )}`
                : gt`${plural(
                    { count },
                    {
                      one: part`${{ mac: peer.label }}: ${{ count }} row · asleep`,
                      other: part`${{ mac: peer.label }}: ${{ count }} rows · asleep`,
                    },
                  )}`}
            </Text>
            <Text className="text-xs text-foreground-muted">
              {synced === null
                ? gt`Never synced`
                : since === null
                  ? gt`Synced ${{ synced }}`
                  : gt`Synced ${{ synced }} · mirrored back to ${{ since }}`}
            </Text>
            {peer.lastError ? (
              <Text className="text-xs text-danger-foreground">{peer.lastError}</Text>
            ) : null}
          </View>
        );
      })}
      {writerId && canManage && !isAutomatic ? (
        <Button
          size="compact"
          disabled={busy}
          onPress={resetToAutomatic}
          label={gt`Use automatic`}
        />
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </View>
  );
}
