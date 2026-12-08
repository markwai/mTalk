import { useAtomValue } from "@effect/atom-react";
import {
  fleetHitState,
  fleetSearchRoute,
  fleetSearchSources,
  mergeFleetMatches,
} from "@t3tools/client-runtime/mtalk/fleet";
import type {
  EnvironmentId,
  FleetSearchHostReach,
  FleetSearchMatch,
  ThreadId,
} from "@t3tools/contracts";
import { T, Var, useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { Alert, Pressable, Text, View } from "react-native";

import { relativeTime } from "../lib/time";
import { environmentPresentations } from "../state/presentation";
import { useAtomCommand } from "../state/use-atom-command";
import { mtalkFleetEnvironment } from "./fleetState";

interface MatchesState {
  readonly environmentId: EnvironmentId | null;
  readonly query: string;
  readonly items: ReadonlyArray<FleetSearchMatch>;
  readonly searchHost: FleetSearchHostReach | null;
}

/** The oldest row the search host still mirrors from another Mac, or null when unknown. */
function mirrorReach(
  peers: ReadonlyArray<{ readonly isLocal: boolean; readonly oldestItemAt?: string | null }>,
) {
  let oldest: string | null = null;
  for (const peer of peers) {
    if (peer.isLocal || !peer.oldestItemAt) continue;
    if (oldest === null || Date.parse(peer.oldestItemAt) < Date.parse(oldest)) {
      oldest = peer.oldestItemAt;
    }
  }
  return oldest;
}

export function FleetSearchSection(props: {
  readonly query: string;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  /** The Mac the thread list is filtered to; fleet hits from other Macs are left out. */
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly onSelectThread?: (environmentId: EnvironmentId, threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const trimmed = props.query.trim();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  // The search host holds asleep Macs' rows; without it the first connected Mac answers alone.
  const route = fleetSearchRoute(presentations, props.environmentIds[0] ?? null);
  const sourcesKey = fleetSearchSources(route, props.environmentIds[0] ?? null).join("\n");
  const filter = props.selectedEnvironmentId;
  const hostId = route.hostStatus === "connected" ? route.environmentId : null;
  const searchFleet = useAtomCommand(mtalkFleetEnvironment.searchCommand, { reportFailure: false });
  const fetchStatus = useAtomCommand(mtalkFleetEnvironment.statusCommand, { reportFailure: false });
  const [matchesState, setMatchesState] = useState<MatchesState>({
    environmentId: null,
    query: "",
    items: [],
    searchHost: null,
  });
  const [reach, setReach] = useState<{
    readonly environmentId: EnvironmentId;
    readonly oldestItemAt: string | null;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounced RPC search on the search host and this device's Mac
  useEffect(() => {
    if (sourcesKey === "" || trimmed.length < 2) return;
    let cancelled = false;
    const sources = sourcesKey.split("\n") as EnvironmentId[];
    const timer = setTimeout(() => {
      void Promise.all(
        sources.map((environmentId) =>
          searchFleet({
            environmentId,
            input: {
              query: trimmed,
              limit: 12,
              includeArchived: true,
              includeLocal: true,
              ...(filter ? { environmentId: filter } : {}),
            },
          }).catch(() => null),
        ),
      ).then((results) => {
        if (cancelled) return;
        const answered = results.flatMap((result) =>
          result?._tag === "Success" ? [result.value] : [],
        );
        setMatchesState({
          environmentId: sources[0] ?? null,
          query: trimmed,
          items: mergeFleetMatches(...answered.map((result) => result.matches)),
          searchHost: answered.find((result) => result.searchHost)?.searchHost ?? null,
        });
      });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [sourcesKey, trimmed, filter, searchFleet]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads how far back the search host's mirror reaches over RPC
  useEffect(() => {
    if (!hostId) return;
    let cancelled = false;
    void fetchStatus({ environmentId: hostId, input: {} })
      .then((result) => {
        if (cancelled) return;
        setReach({
          environmentId: hostId,
          oldestItemAt:
            result._tag === "Success" && result.value.isSearchHost
              ? mirrorReach(result.value.peers)
              : null,
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [hostId, fetchStatus]);

  const current =
    matchesState.environmentId === route.environmentId && matchesState.query === trimmed;
  // Upstream search already lists live threads on Macs this device is connected to.
  const matches = (current ? matchesState.items : []).filter(
    (m) =>
      (filter === null || m.environmentId === filter) &&
      (m.archived || m.source === "tool" || fleetHitState(m, presentations) !== "open"),
  );
  const hostReach = current ? matchesState.searchHost : null;
  // This device's Mac may reach the search host when this device cannot, and say so.
  const hostOffline = hostReach ? !hostReach.reachable : route.hostStatus === "offline";
  if (trimmed.length < 2 || (matches.length === 0 && !hostOffline)) return null;
  const hostLabel = hostReach?.label ?? route.host?.label ?? route.host?.environmentId ?? "";
  const oldest = reach !== null && reach.environmentId === hostId ? reach.oldestItemAt : null;
  const reachSince = oldest ? new Date(oldest).toLocaleDateString() : null;

  return (
    <View className="mt-4 px-4 pb-6">
      <Text className="mb-2 text-xs font-semibold uppercase tracking-wider text-foreground-muted">
        <T>Other Macs</T>
      </Text>
      {hostOffline ? (
        <Text className="mb-2 text-xs text-warning-foreground">
          <T>
            Search host <Var>{hostLabel}</Var> is not connected. Showing only this device&apos;s
            Mac; asleep Macs appear once the search host is reachable.
          </T>
        </Text>
      ) : reachSince ? (
        <Text className="mb-2 text-xs text-foreground-muted">
          <T>
            Asleep Macs are mirrored back to <Var>{reachSince}</Var>.
          </T>
        </Text>
      ) : null}
      <View className="gap-2">
        {matches.map((match) => {
          const syncedAgo = match.lastSyncedAt
            ? relativeTime(match.lastSyncedAt, undefined, messages)
            : gt`never`;
          const state = fleetHitState(match, presentations);
          return (
            <Pressable
              key={`${match.environmentId}:${match.threadId}:${match.source}`}
              className="rounded-xl border border-border/60 bg-card/60 px-3.5 py-2.5"
              onPress={() => {
                if (state === "asleep") {
                  Alert.alert(
                    gt`${{ machine: match.machineLabel }} is asleep`,
                    gt`The thread opens once that Mac wakes. Last synced ${{ syncedAgo }}\n\n${{ title: match.title }}\n${{ snippet: match.snippet }}`,
                  );
                  return;
                }
                if (state === "unconnected") {
                  Alert.alert(
                    gt`${{ machine: match.machineLabel }} is not connected from this device`,
                    gt`Connect it under Environments to open this thread.\n\n${{ title: match.title }}\n${{ snippet: match.snippet }}`,
                  );
                  return;
                }
                if (state === "reconnecting") {
                  Alert.alert(
                    gt`Reconnecting to ${{ machine: match.machineLabel }}`,
                    gt`Try again once it reconnects.\n\n${{ title: match.title }}\n${{ snippet: match.snippet }}`,
                  );
                  return;
                }
                props.onSelectThread?.(match.environmentId, match.threadId);
              }}
            >
              <View className="flex-row items-center justify-between gap-2">
                <Text className="flex-1 text-sm font-medium text-foreground" numberOfLines={1}>
                  {match.title}
                </Text>
                <Text
                  className={
                    state === "open"
                      ? "text-2xs font-medium text-foreground-muted"
                      : "text-2xs font-medium text-warning-foreground"
                  }
                >
                  {state === "open"
                    ? match.machineLabel
                    : state === "asleep"
                      ? gt`${{ machine: match.machineLabel }} · asleep (${{ syncedAgo }})`
                      : state === "reconnecting"
                        ? gt`${{ machine: match.machineLabel }} · reconnecting`
                        : gt`${{ machine: match.machineLabel }} · not connected (${{ syncedAgo }})`}
                </Text>
              </View>
              <Text className="mt-0.5 text-xs text-foreground-muted" numberOfLines={1}>
                {match.source === "tool" && match.archived
                  ? gt`${{ project: match.projectTitle }} · archived tool call`
                  : match.source === "tool"
                    ? gt`${{ project: match.projectTitle }} · tool call`
                    : match.archived
                      ? gt`${{ project: match.projectTitle }} · archived`
                      : match.projectTitle}
              </Text>
              {match.snippet ? (
                <Text className="mt-1 text-xs text-foreground/80" numberOfLines={3}>
                  {match.snippet}
                </Text>
              ) : null}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}
