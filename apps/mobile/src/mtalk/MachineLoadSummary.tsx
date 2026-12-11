import { useAtomValue } from "@effect/atom-react";
import {
  formatMachineLoadActivity,
  formatMachineLoadSummary,
  type MachineLoad,
  type MachineLoadTone,
} from "@t3tools/client-runtime/mtalk/fleetMachines";
import type { EnvironmentId } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../components/ui/AppText";
import { cn } from "../lib/cn";
import { mobileMachineLoad } from "./machineLoadAtom";

type ConnectedMachineLoadTone = Exclude<MachineLoadTone, "offline">;

export const MOBILE_LOAD_DOT_CLASS: Record<ConnectedMachineLoadTone, string> = {
  idle: "bg-adaptive-emerald-600-400",
  active: "bg-adaptive-sky-600-400",
  busy: "bg-warning-foreground",
  severe: "bg-danger-foreground",
};

export const MOBILE_LOAD_TEXT_CLASS: Record<ConnectedMachineLoadTone, string> = {
  idle: "text-foreground-muted",
  active: "text-foreground-muted",
  busy: "font-t3-semibold text-warning-foreground",
  severe: "font-t3-semibold text-danger-foreground",
};

export function useMobileMachineLoad(environmentId: EnvironmentId | null | undefined): {
  readonly load: MachineLoad;
  readonly summary: string | null;
  readonly activity: string | null;
} {
  const m = useMessages();
  const load = useAtomValue(mobileMachineLoad.loadAtom(environmentId));
  return {
    load,
    summary: formatMachineLoadSummary(load, m),
    activity: formatMachineLoadActivity(load, m),
  };
}

export function MachineLoadDot({
  environmentId,
  size = 6,
}: {
  readonly environmentId: EnvironmentId | null | undefined;
  readonly size?: number;
}) {
  const load = useAtomValue(mobileMachineLoad.loadAtom(environmentId));
  if (load.tone === "offline") return null;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no"
      className={cn("shrink-0 rounded-full", MOBILE_LOAD_DOT_CLASS[load.tone])}
      style={{ width: size, height: size }}
    />
  );
}

export function MachineLoadBadgeContent({
  load,
  summary,
  showDot = true,
}: {
  readonly load: MachineLoad;
  readonly summary: string | null;
  readonly showDot?: boolean;
}) {
  if (load.tone === "offline" || summary === null) return null;
  return (
    <View className="flex-row items-center gap-1.5">
      {showDot ? (
        <View
          accessibilityElementsHidden
          importantForAccessibility="no"
          className={cn("size-1.5 shrink-0 rounded-full", MOBILE_LOAD_DOT_CLASS[load.tone])}
        />
      ) : null}
      <Text
        numberOfLines={1}
        className={cn("shrink text-xs tabular-nums", MOBILE_LOAD_TEXT_CLASS[load.tone])}
      >
        {summary}
      </Text>
    </View>
  );
}

export function MachineLoadBadgeLine({
  environmentId,
  showDot = true,
}: {
  readonly environmentId: EnvironmentId | null | undefined;
  readonly showDot?: boolean;
}) {
  const { load, summary } = useMobileMachineLoad(environmentId);
  return <MachineLoadBadgeContent load={load} summary={summary} showDot={showDot} />;
}
