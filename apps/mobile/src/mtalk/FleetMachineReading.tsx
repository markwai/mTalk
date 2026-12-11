import { useAtomValue } from "@effect/atom-react";
import {
  deriveFleetMachineReading,
  deriveMachineLoad,
  formatCompactBytes,
  type StrainTone,
} from "@t3tools/client-runtime/mtalk/fleetMachines";
import type { EnvironmentId, HostResourcesSnapshot } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";

import { AppText as Text } from "../components/ui/AppText";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { formatMobileMachineLoadActivity, MOBILE_LOAD_TEXT_CLASS } from "./MachineLoadSummary";
import { mobileMachineLoad } from "./machineLoadAtom";

const IDLE_HOST_RESOURCES_ATOM = Atom.make(
  AsyncResult.initial<HostResourcesSnapshot, never>(),
).pipe(Atom.withLabel("mobile-fleet-machines:idle"));

function toneClass(tone: StrainTone): string {
  if (tone === "out") return "font-t3-semibold text-danger-foreground";
  if (tone === "warn") return "font-t3-semibold text-warning-foreground";
  return "text-foreground-muted";
}

/** One-line CPU, memory and free-disk reading for a connected machine in the fleet list. */
export function FleetMachineReading({
  environmentId,
  active,
}: {
  readonly environmentId: EnvironmentId;
  readonly active: boolean;
}) {
  const gt = useGT();
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const connected = presentation?.connection.phase === "connected";
  const config = presentation?.serverConfig;
  const activeThreads = useAtomValue(mobileMachineLoad.activeThreadCountAtom(environmentId));
  const result = useAtomValue(
    active && connected
      ? serverEnvironment.liveHostResources({ environmentId, input: {} })
      : IDLE_HOST_RESOURCES_ATOM,
  );
  if (!connected) return null;

  // Leaving the query drops its cached sample (`idleTtlMs: 0`), so a reconnect reads afresh.
  const snapshot = result._tag === "Success" ? result.value : null;
  const supportsHostPressure = config?.environment.capabilities.hostPressure === true;
  const load = deriveMachineLoad({
    connected,
    activeThreads,
    pressure: config?.hostPressure,
    supportsHostPressure,
  });
  const activityLabel = formatMobileMachineLoadActivity(gt, load);
  const reading = deriveFleetMachineReading({
    connected,
    snapshot,
    pressure: config?.hostPressure,
    supportsHostPressure,
  });

  return (
    <Text numberOfLines={1} className="text-xs tabular-nums text-foreground-muted">
      {activityLabel !== null && load.tone !== "offline" ? (
        <>
          <Text className={MOBILE_LOAD_TEXT_CLASS[load.tone]}>{activityLabel}</Text>
          {" · "}
        </>
      ) : null}
      <Text className={toneClass(reading.cpu.tone)}>
        {reading.cpu.percent === null ? gt`CPU –` : gt`CPU ${{ percent: reading.cpu.percent }}%`}
      </Text>
      {" · "}
      <Text className={toneClass(reading.memory.tone)}>
        {reading.memory.percent === null
          ? gt`Mem –`
          : gt`Mem ${{ percent: reading.memory.percent }}%`}
      </Text>
      {" · "}
      <Text className={toneClass(reading.disk.tone)}>
        {reading.disk.freeBytes === null
          ? gt`Disk –`
          : gt`${{ free: formatCompactBytes(reading.disk.freeBytes) }} free`}
      </Text>
    </Text>
  );
}
