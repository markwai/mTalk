import { useAtomValue } from "@effect/atom-react";
import {
  fleetSearchKey,
  fleetSearchRequests,
  summarizeFleetSearch,
  type FleetSearchRequest,
} from "@t3tools/client-runtime/mtalk/fleet";
import type { FleetSearchResult } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { usePrimaryEnvironmentId } from "../state/environments";
import { useAtomCommand } from "../state/use-atom-command";
import { fleetSearchRouteAtom, mtalkFleetEnvironment } from "./fleetState";

interface FleetSearchState {
  readonly key: string;
  readonly requests: ReadonlyArray<FleetSearchRequest>;
  readonly results: ReadonlyArray<FleetSearchResult | null>;
}

const EMPTY: FleetSearchState = { key: "", requests: [], results: [] };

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
  const [state, setState] = useState<FleetSearchState>(EMPTY);

  const trimmed = input.query.trim();
  const requests = fleetSearchRequests(route, primaryEnvironmentId ?? null);
  const key = fleetSearchKey(requests, trimmed);
  const shouldSearch =
    input.enabled && requests.length > 0 && trimmed.length >= 2 && !trimmed.startsWith(">");
  const { limit } = input;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounced RPC search on the search host and this device's Mac
  useEffect(() => {
    if (!shouldSearch) return;
    let cancelled = false;
    const [pending, query] = JSON.parse(key) as [ReadonlyArray<FleetSearchRequest>, string];
    const timer = setTimeout(() => {
      void Promise.all(
        pending.map((request) =>
          searchFleet({
            environmentId: request.environmentId,
            input: {
              query,
              limit,
              includeArchived: true,
              includeLocal: true,
              ...(request.scope ? { environmentId: request.scope } : {}),
            },
          })
            .then((result) => (result._tag === "Success" ? result.value : null))
            .catch(() => null),
        ),
      ).then((results) => {
        if (!cancelled) setState({ key, requests: pending, results });
      });
    }, 140);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [shouldSearch, key, limit, searchFleet]);

  const current = shouldSearch && state.key === key;
  const summary = current ? summarizeFleetSearch(route, state.requests, state.results) : null;
  return {
    route,
    shouldSearch,
    query: trimmed,
    matches: summary?.matches ?? [],
    hostOffline: summary?.hostOffline ?? false,
    hostLabel: summary?.hostLabel ?? route.host?.label ?? route.host?.environmentId ?? "",
    mirrorReachAt: summary?.mirrorReachAt ?? null,
  };
}
