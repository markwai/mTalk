import { useAtomValue } from "@effect/atom-react";
import type {
  MachineLoad,
  MachineLoadPressureItem,
  MachineLoadTone,
} from "@t3tools/client-runtime/mtalk/fleetMachines";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../components/ui/AppText";
import { cn } from "../lib/cn";
import { mobileMachineLoad } from "./machineLoadAtom";

type GT = ReturnType<typeof useGT>;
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

function formatPressureItem(gt: GT, item: MachineLoadPressureItem): string {
  if (item.level === "severe") {
    switch (item.kind) {
      case "cpu":
        return gt({ context: "severe machine pressure summary" })`CPU overloaded`;
      case "memory":
        return gt({ context: "severe machine pressure summary" })`Low memory`;
      case "disk":
        return gt({ context: "severe machine pressure summary" })`Disk almost full`;
      case "io":
        return gt({ context: "severe machine pressure summary" })`Disk I/O stalled`;
    }
  }
  switch (item.kind) {
    case "cpu":
      return gt({ context: "elevated machine pressure summary" })`CPU elevated`;
    case "memory":
      return gt({ context: "elevated machine pressure summary" })`Memory elevated`;
    case "disk":
      return gt({ context: "elevated machine pressure summary" })`Disk low`;
    case "io":
      return gt({ context: "elevated machine pressure summary" })`Disk I/O elevated`;
  }
}

export function formatMobileMachineLoadActivity(gt: GT, load: MachineLoad): string | null {
  if (load.tone === "offline") return null;
  if (load.activeThreads === 0) {
    return gt({ context: "machine load when no threads are running" })`Idle`;
  }
  return gt({ context: "count of active running threads on a machine" })`${{
    count: load.activeThreads,
  }} running`;
}

export function formatMobileMachineLoadSummary(gt: GT, load: MachineLoad): string | null {
  if (load.tone === "offline") return null;
  const parts: Array<string> = [];
  if (load.activeThreads > 0) {
    parts.push(
      gt({ context: "count of active running threads on a machine" })`${{
        count: load.activeThreads,
      }} running`,
    );
  }
  for (const item of load.pressuredKinds) {
    parts.push(formatPressureItem(gt, item));
  }
  if (parts.length === 0) {
    return gt({ context: "machine load when no threads are running" })`Idle`;
  }
  if (load.pressuredKinds.length === 0 && load.pressureKnown) {
    parts.push(gt({ context: "machine pressure is normal" })`Calm`);
  }
  return parts.join(" · ");
}

export function useMobileMachineLoad(environmentId: EnvironmentId | null | undefined) {
  const gt = useGT();
  const load = useAtomValue(mobileMachineLoad.loadAtom(environmentId));
  return {
    load,
    summary: formatMobileMachineLoadSummary(gt, load),
    activity: formatMobileMachineLoadActivity(gt, load),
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

export function MachineLoadBadgeLine({
  environmentId,
}: {
  readonly environmentId: EnvironmentId | null | undefined;
}) {
  const { load, summary } = useMobileMachineLoad(environmentId);
  if (load.tone === "offline" || summary === null) return null;
  return (
    <View className="flex-row items-center gap-1.5">
      <View
        accessibilityElementsHidden
        importantForAccessibility="no"
        className={cn("size-1.5 shrink-0 rounded-full", MOBILE_LOAD_DOT_CLASS[load.tone])}
      />
      <Text
        numberOfLines={1}
        className={cn("shrink text-xs tabular-nums", MOBILE_LOAD_TEXT_CLASS[load.tone])}
      >
        {summary}
      </Text>
    </View>
  );
}
