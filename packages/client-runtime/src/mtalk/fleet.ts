import {
  WS_METHODS,
  type EnvironmentId,
  type FleetSearchHostChoice,
  type FleetSearchMatch,
  type FleetSearchResult,
} from "@t3tools/contracts";
import { latestHostChoice } from "@t3tools/shared/mtalk/usage/host";
import type { Atom } from "effect/reactivity";

import { usageHostWriter } from "./usage/host.ts";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type * as Persistence from "../platform/persistence.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "../state/runtime.ts";

export function createMtalkFleetEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  return {
    search: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "mtalk:fleet:search",
      tag: WS_METHODS.mtalkFleetSearch,
    }),
    searchCommand: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleet:search-command",
      tag: WS_METHODS.mtalkFleetSearch,
    }),
    status: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "mtalk:fleet:status",
      tag: WS_METHODS.mtalkFleetStatus,
    }),
    statusCommand: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleet:status-command",
      tag: WS_METHODS.mtalkFleetStatus,
    }),
    updateConfig: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleet:update-config",
      tag: WS_METHODS.mtalkFleetUpdateConfig,
    }),
    syncNow: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleet:sync-now",
      tag: WS_METHODS.mtalkFleetSyncNow,
    }),
    listRepos: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "mtalk:fleet:list-repos",
      tag: WS_METHODS.mtalkFleetListRepos,
    }),
    listReposCommand: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleet:list-repos-command",
      tag: WS_METHODS.mtalkFleetListRepos,
    }),
    upsertRepo: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleet:upsert-repo",
      tag: WS_METHODS.mtalkFleetUpsertRepo,
    }),
    importReposJson: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleet:import-repos-json",
      tag: WS_METHODS.mtalkFleetImportReposJson,
    }),
    ensureRepo: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleet:ensure-repo",
      tag: WS_METHODS.mtalkFleetEnsureRepo,
    }),
    previewClone: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "mtalk:fleet:preview-clone",
      tag: WS_METHODS.mtalkFleetPreviewClone,
      staleTimeMs: 15_000,
    }),
    setSearchHost: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleet:search-host:set",
      tag: WS_METHODS.mtalkSearchHostSet,
    }),
    clearSearchHost: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:fleet:search-host:clear",
      tag: WS_METHODS.mtalkSearchHostClear,
    }),
  };
}

type FleetPresentations = ReadonlyMap<
  EnvironmentId,
  {
    readonly connection: { readonly phase: string };
    readonly serverConfig: { readonly mtalkSearchHost?: unknown } | null;
  }
>;

export interface FleetSearchRoute {
  /** The Mac this device asks for fleet search, or null with nothing to ask. */
  readonly environmentId: EnvironmentId | null;
  /** The fleet's chosen search host, or null when none is chosen. */
  readonly host: FleetSearchHostChoice | null;
  /** `offline`: a host is chosen but this device is not connected to it, so its own Mac answers. */
  readonly hostStatus: "none" | "connected" | "offline";
}

/**
 * Fleet search goes to the search host when this device is connected to it, since only the host
 * holds other Macs' rows. Otherwise the device's own Mac answers with what it has.
 */
export function fleetSearchRoute(
  presentations: FleetPresentations,
  primaryEnvironmentId: EnvironmentId | null,
): FleetSearchRoute {
  const connected = (id: EnvironmentId) => presentations.get(id)?.connection.phase === "connected";
  const fallback =
    primaryEnvironmentId !== null && connected(primaryEnvironmentId)
      ? primaryEnvironmentId
      : ([...presentations.keys()].find(connected) ?? primaryEnvironmentId);
  const choice = latestHostChoice(presentations, "mtalkSearchHost");
  const host = choice?.environmentId ? choice : null;
  if (!host?.environmentId) return { environmentId: fallback, host: null, hostStatus: "none" };
  if (connected(host.environmentId)) {
    return { environmentId: host.environmentId, host, hostStatus: "connected" };
  }
  return { environmentId: fallback, host, hostStatus: "offline" };
}

/**
 * What opening a fleet hit does on this device: `open` when its Mac is connected here,
 * `reconnecting` while this device is getting back to it, `asleep` when the search host could not
 * reach it either, `unconnected` when it is awake but not paired with this device.
 */
export function fleetHitState(
  match: Pick<FleetSearchMatch, "environmentId" | "reachable">,
  presentations: FleetPresentations,
): "open" | "reconnecting" | "asleep" | "unconnected" {
  const phase = presentations.get(match.environmentId)?.connection.phase;
  if (phase === "connected") return "open";
  if (phase === "connecting" || phase === "reconnecting") return "reconnecting";
  return match.reachable ? "unconnected" : "asleep";
}

/**
 * A connected Mac that can save the fleet's search host. Macs from before the search host existed
 * report no `mtalkSearchHost` and do not know the RPC, so they are skipped.
 */
export function searchHostWriter(
  presentations: ReadonlyMap<
    EnvironmentId,
    {
      readonly connection: { readonly phase: string };
      readonly serverConfig: {
        readonly mtalkUsageHostWritable?: boolean;
        readonly mtalkSearchHost?: unknown;
      } | null;
    }
  >,
  allowed: (id: EnvironmentId) => boolean,
  preferred: EnvironmentId | null = null,
) {
  return usageHostWriter(
    presentations,
    (id) => presentations.get(id)?.serverConfig?.mtalkSearchHost !== undefined && allowed(id),
    preferred,
  );
}

/** One fleet search call: the Mac asked, and the one Mac's rows it is narrowed to, if any. */
export interface FleetSearchRequest {
  readonly environmentId: EnvironmentId;
  readonly scope: EnvironmentId | null;
}

/**
 * The calls fleet search makes. A connected search host answers for the fleet, and this device's
 * own Mac answers only its own rows (which the host's capped mirror may have evicted), so it never
 * forwards back to the host. A `filter` to one Mac asks only whichever Mac holds that Mac's rows.
 */
export function fleetSearchRequests(
  route: FleetSearchRoute,
  localEnvironmentId: EnvironmentId | null,
  filter: EnvironmentId | null = null,
): ReadonlyArray<FleetSearchRequest> {
  if (route.environmentId === null) return [];
  const separateLocal =
    route.hostStatus === "connected" &&
    localEnvironmentId !== null &&
    localEnvironmentId !== route.environmentId;
  if (!separateLocal) return [{ environmentId: route.environmentId, scope: filter }];
  if (filter === localEnvironmentId) return [{ environmentId: localEnvironmentId, scope: filter }];
  if (filter !== null) return [{ environmentId: route.environmentId, scope: filter }];
  return [
    { environmentId: route.environmentId, scope: null },
    { environmentId: localEnvironmentId, scope: localEnvironmentId },
  ];
}

/** Identifies one search, so hits from an earlier query, Mac or filter are never shown. */
export function fleetSearchKey(requests: ReadonlyArray<FleetSearchRequest>, query: string) {
  return JSON.stringify([requests, query]);
}

/**
 * What a fleet search found, from each request's result (null when that call failed). The host
 * counts as offline when this device asked it directly and got no answer, or when the Mac that
 * asked it on this device's behalf says it could not reach it.
 */
export function summarizeFleetSearch(
  route: FleetSearchRoute,
  requests: ReadonlyArray<FleetSearchRequest>,
  results: ReadonlyArray<FleetSearchResult | null>,
) {
  const answered = results.filter((result) => result !== null);
  const relayed = answered.find((result) => result.searchHost)?.searchHost ?? null;
  const askedHost = requests.findIndex((request) => request.environmentId === route.environmentId);
  const hostOffline =
    route.hostStatus === "connected"
      ? askedHost !== -1 && results[askedHost] === null
      : route.hostStatus === "offline"
        ? requests.some((request) => request.scope !== request.environmentId) &&
          (relayed === null || !relayed.reachable)
        : false;
  let mirrorReachAt: string | null = null;
  for (const result of answered) {
    const reach = result.mirrorReachAt ?? null;
    if (reach !== null && (mirrorReachAt === null || Date.parse(reach) > Date.parse(mirrorReachAt)))
      mirrorReachAt = reach;
  }
  return {
    matches: mergeFleetMatches(...answered.map((result) => result.matches)),
    hostOffline,
    hostLabel: relayed?.label ?? route.host?.label ?? route.host?.environmentId ?? "",
    mirrorReachAt,
  };
}

/**
 * Whether to show fleet results. With no hits it still shows how far back the mirror reaches, so
 * a miss is not mistaken for proof that nothing older exists.
 */
export function showFleetSearchSection(input: {
  readonly query: string;
  readonly hitCount: number;
  readonly hostOffline: boolean;
  readonly mirrorReachAt: string | null;
}) {
  return (
    input.query.trim().length >= 2 &&
    (input.hitCount > 0 || input.hostOffline || input.mirrorReachAt !== null)
  );
}

/**
 * The search host's hits first, then this Mac's own ones it lacks. The host caps its mirror, so
 * older tool calls it evicted stay findable from the Mac that ran them.
 */
export function mergeFleetMatches(
  ...results: ReadonlyArray<ReadonlyArray<FleetSearchMatch>>
): ReadonlyArray<FleetSearchMatch> {
  const seen = new Set<string>();
  const merged: FleetSearchMatch[] = [];
  for (const match of results.flat()) {
    const key = `${match.environmentId}:${match.threadId}:${match.source}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(match);
  }
  return merged;
}
