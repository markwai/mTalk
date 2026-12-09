import type { EnvironmentId } from "@t3tools/contracts";

import { useEnvironmentQuery } from "../state/query";
import { mtalkRemoteEnvironment } from "./remoteState";

const EMPTY_FLEET_IDS: ReadonlySet<EnvironmentId> = new Set();

/**
 * Environment IDs currently in `environmentId`'s signed-in GitHub fleet (excluding removed Macs).
 */
export function useFleetEnvironmentIds(
  environmentId: EnvironmentId | null,
): ReadonlySet<EnvironmentId> {
  const profile = useEnvironmentQuery(
    environmentId ? mtalkRemoteEnvironment.profileStatus({ environmentId, input: {} }) : null,
  );
  const data = profile.data;
  if (!data || !data.signedIn || data.removedFromFleet) return EMPTY_FLEET_IDS;
  const ids = new Set<EnvironmentId>(data.environments.map((entry) => entry.environmentId));
  ids.add(data.localEnvironmentId);
  return ids;
}
