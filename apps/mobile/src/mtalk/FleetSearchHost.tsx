import { useAtomValue } from "@effect/atom-react";
import { fleetSearchRoute } from "@t3tools/client-runtime/mtalk/fleet";
import { usageCommandError } from "@t3tools/client-runtime/mtalk/usage/detection";
import type { EnvironmentId, FleetStatusResult } from "@t3tools/contracts";
import { T, Var, useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../components/ui/AppText";
import { Button } from "../components/ui/Button";
import { environmentPresentations } from "../state/presentation";
import { useAtomCommand } from "../state/use-atom-command";
import { mtalkFleetEnvironment, searchHostWriterAtom } from "./fleetState";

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
}: {
  readonly environmentId: EnvironmentId;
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
          <T>Search host</T>
        </Text>
      </View>
    );
  }
  if (!writerId || !canManage) return null;
  return (
    <View className="gap-2">
      <Button
        size="compact"
        disabled={busy}
        onPress={() => void choose(environmentId)}
        label={gt`Make search host`}
      />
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
  const [status, setStatus] = useState<FleetStatusResult | null>(null);
  const source = route.hostStatus === "connected" ? route.environmentId : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the search host's mirror status over RPC
  useEffect(() => {
    if (!source) return;
    let cancelled = false;
    void fetchStatus({ environmentId: source, input: {} })
      .then((result) => {
        if (!cancelled) setStatus(result._tag === "Success" ? result.value : null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [source, fetchStatus]);

  if (!route.host) return null;
  const hostLabel = route.host.label ?? route.host.environmentId ?? "";
  const peers = source && status?.isSearchHost ? status.peers.filter((peer) => !peer.isLocal) : [];
  return (
    <View className="gap-2 rounded-2xl bg-subtle p-3">
      <Text className="text-sm font-t3-medium text-foreground">
        <T>
          Search host: <Var>{hostLabel}</Var>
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
      {peers.map((peer) => (
        <Text key={peer.environmentId} className="text-xs text-foreground-muted">
          {gt`${{ mac: peer.label }}: ${{ rows: peer.threadCount + peer.itemCount }} rows · ${{ state: peer.reachable ? gt`awake` : gt`asleep` }}${{ error: peer.lastError ? ` · ${peer.lastError}` : "" }}`}
        </Text>
      ))}
      {writerId && canManage ? (
        <Button
          size="compact"
          disabled={busy}
          onPress={() => void choose(null)}
          label={gt`No search host`}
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
