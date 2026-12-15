import { useAtomValue } from "@effect/atom-react";
import { sortFleetMachines } from "@t3tools/client-runtime/mtalk/fleetMachines";
import type { EnvironmentId } from "@t3tools/contracts";

import { usageAccountOrderAtom } from "../usage/state";
import { environmentPresentations } from "../../state/presentation";
import {
  ThreadDetailsAccountUsageSections,
  useThreadDetailsAccountUsage,
} from "../usage/ThreadDetailsAccountUsage";
import { type FleetMachineEntry, ThreadDetailsFleetMachines } from "./ThreadDetailsFleetMachines";

/**
 * Shared thread-details header card holding account usage above fleet machines, sharing one
 * height cap and scroll container and rendering whenever either section has rows.
 */
export function ThreadDetailsFleetHeader({
  activeEnvironmentId,
}: {
  readonly activeEnvironmentId: EnvironmentId | null;
}) {
  const accountUsage = useThreadDetailsAccountUsage();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const { card } = useAtomValue(usageAccountOrderAtom);
  const machines = sortFleetMachines(
    [...presentations].flatMap(([environmentId, presentation]): FleetMachineEntry[] =>
      card.showMachines &&
      presentation.entry.enabled &&
      !card.hiddenMachines.includes(environmentId)
        ? [{ environmentId, label: presentation.entry.target.label, presentation }]
        : [],
    ),
    activeEnvironmentId,
  );

  if (accountUsage.sections.length === 0 && machines.length === 0) return null;

  return (
    <div
      className="dropdown-glass isolate overflow-hidden rounded-2xl px-2 pt-0.5 pb-1.5"
      data-thread-details-fleet-header
    >
      {/* Capped so Thread details below keeps room however many accounts and machines there are. */}
      <div className="max-h-[min(26rem,45dvh)] overflow-y-auto">
        <ThreadDetailsAccountUsageSections
          sections={accountUsage.sections}
          now={accountUsage.now}
        />
        <ThreadDetailsFleetMachines machines={machines} activeEnvironmentId={activeEnvironmentId} />
      </div>
    </div>
  );
}
