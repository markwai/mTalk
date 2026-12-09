import type { EnvironmentId } from "@t3tools/contracts";

import { usePrimaryEnvironmentId } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import { mtalkRemoteEnvironment } from "./remoteState";

const EMPTY_FLEET_IDS: ReadonlySet<EnvironmentId> = new Set();

/**
 * Environment IDs currently published in this Mac's signed-in GitHub fleet (excluding removed
 * Macs). Used to mark fleet links as managed automatically instead of offering manual unlink.
 */
export function useFleetEnvironmentIds(): ReadonlySet<EnvironmentId> {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const profile = useEnvironmentQuery(
    primaryEnvironmentId
      ? mtalkRemoteEnvironment.profileStatus({ environmentId: primaryEnvironmentId, input: {} })
      : null,
  );
  const data = profile.data;
  if (!data || !data.signedIn || data.removedFromFleet) return EMPTY_FLEET_IDS;
  const ids = new Set<EnvironmentId>(data.environments.map((entry) => entry.environmentId));
  ids.add(data.localEnvironmentId);
  return ids;
}
