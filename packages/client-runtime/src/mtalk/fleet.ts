import {
  WS_METHODS,
  type EnvironmentId,
  type FleetSearchHostChoice,
  type FleetSearchMatch,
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

/** The Macs fleet search asks: the search host, and this device's own Mac when that differs. */
export function fleetSearchSources(
  route: FleetSearchRoute,
  localEnvironmentId: EnvironmentId | null,
) {
  if (route.environmentId === null) return [];
  return route.hostStatus === "connected" &&
    localEnvironmentId !== null &&
    localEnvironmentId !== route.environmentId
    ? [route.environmentId, localEnvironmentId]
    : [route.environmentId];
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
