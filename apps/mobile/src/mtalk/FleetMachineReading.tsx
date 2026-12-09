import { useAtomValue } from "@effect/atom-react";
import {
  deriveFleetMachineReading,
  formatCompactBytes,
  type StrainTone,
} from "@t3tools/client-runtime/mtalk/fleetMachines";
import type { EnvironmentId, HostResourcesSnapshot } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useState } from "react";

import { AppText as Text } from "../components/ui/AppText";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";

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
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const result = useAtomValue(
    active && connected
      ? serverEnvironment.liveHostResources({ environmentId, input: {} })
      : IDLE_HOST_RESOURCES_ATOM,
  );
  const sample = result._tag === "Success" ? result.value : null;
  const [tracked, setTracked] = useState<{
    readonly environmentId: EnvironmentId;
    readonly last: HostResourcesSnapshot | null;
    readonly stale: HostResourcesSnapshot | null;
  }>({ environmentId, last: null, stale: null });

  const sameEnv = tracked.environmentId === environmentId;
  const last = sameEnv ? tracked.last : null;
  const stale = sameEnv ? tracked.stale : null;
  const nextLast = connected && sample !== null ? sample : last;
  const sampleToStale = sample ?? nextLast;
  const nextStale = !connected && sampleToStale !== null ? sampleToStale : stale;

  if (!sameEnv || nextLast !== last || nextStale !== stale) {
    setTracked({ environmentId, last: nextLast, stale: nextStale });
  }

  if (!connected) return null;

  const snapshot = sample !== null && sample !== nextStale ? sample : null;
  const reading = deriveFleetMachineReading({
    connected,
    snapshot,
    pressure: config?.hostPressure,
    supportsHostPressure: config?.environment.capabilities.hostPressure === true,
  });

  return (
    <Text numberOfLines={1} className="text-xs tabular-nums text-foreground-muted">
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
