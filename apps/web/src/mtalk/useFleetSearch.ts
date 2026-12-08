import { useAtomValue } from "@effect/atom-react";
import { fleetSearchSources, mergeFleetMatches } from "@t3tools/client-runtime/mtalk/fleet";
import type { EnvironmentId, FleetSearchHostReach, FleetSearchMatch } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { usePrimaryEnvironmentId } from "../state/environments";
import { useAtomCommand } from "../state/use-atom-command";
import { fleetSearchRouteAtom, mtalkFleetEnvironment } from "./fleetState";

interface FleetSearchState {
  readonly environmentId: EnvironmentId | null;
  readonly query: string;
  readonly items: ReadonlyArray<FleetSearchMatch>;
  readonly searchHost: FleetSearchHostReach | null;
}

const EMPTY: FleetSearchState = { environmentId: null, query: "", items: [], searchHost: null };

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

/**
 * Fleet search for this device: the search host when connected, merged with this device's own Mac
 * so tool calls the host's capped mirror evicted stay findable.
 */
export function useFleetSearch(input: {
  readonly query: string;
  readonly enabled: boolean;
  readonly limit: number;
}) {
  const route = useAtomValue(fleetSearchRouteAtom);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const searchFleet = useAtomCommand(mtalkFleetEnvironment.searchCommand, { reportFailure: false });
  const fetchStatus = useAtomCommand(mtalkFleetEnvironment.statusCommand, { reportFailure: false });
  const [state, setState] = useState<FleetSearchState>(EMPTY);
  const [reach, setReach] = useState<{
    readonly environmentId: EnvironmentId;
    readonly oldestItemAt: string | null;
  } | null>(null);

  const trimmed = input.query.trim();
  const sourcesKey = fleetSearchSources(route, primaryEnvironmentId ?? null).join("\n");
  const shouldSearch =
    input.enabled && sourcesKey !== "" && trimmed.length >= 2 && !trimmed.startsWith(">");
  const hostId = route.hostStatus === "connected" ? route.environmentId : null;
  const { limit } = input;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounced RPC search on the search host and this device's Mac
  useEffect(() => {
    if (!shouldSearch) return;
    let cancelled = false;
    const sources = sourcesKey.split("\n") as EnvironmentId[];
    const timer = setTimeout(() => {
      void Promise.all(
        sources.map((environmentId) =>
          searchFleet({
            environmentId,
            input: { query: trimmed, limit, includeArchived: true, includeLocal: true },
          }).catch(() => null),
        ),
      ).then((results) => {
        if (cancelled) return;
        const answered = results.flatMap((result) =>
          result?._tag === "Success" ? [result.value] : [],
        );
        setState({
          environmentId: sources[0] ?? null,
          query: trimmed,
          items: mergeFleetMatches(...answered.map((result) => result.matches)),
          searchHost: answered.find((result) => result.searchHost)?.searchHost ?? null,
        });
      });
    }, 140);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [shouldSearch, sourcesKey, trimmed, limit, searchFleet]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads how far back the search host's mirror reaches over RPC
  useEffect(() => {
    if (!input.enabled || !hostId) return;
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
  }, [input.enabled, hostId, fetchStatus]);

  const current =
    shouldSearch && state.environmentId === route.environmentId && state.query === trimmed;
  const hostReach = current ? state.searchHost : null;
  return {
    route,
    shouldSearch,
    query: trimmed,
    matches: current ? state.items : [],
    // This device's Mac may reach the search host when this device cannot, and say so.
    hostOffline: hostReach ? !hostReach.reachable : route.hostStatus === "offline",
    hostLabel: hostReach?.label ?? route.host?.label ?? route.host?.environmentId ?? "",
    oldestItemAt: reach !== null && reach.environmentId === hostId ? reach.oldestItemAt : null,
  };
}
