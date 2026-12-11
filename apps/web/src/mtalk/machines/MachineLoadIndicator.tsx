import { useAtomValue } from "@effect/atom-react";
import type {
  MachineLoad,
  MachineLoadPressureItem,
  MachineLoadTone,
} from "@t3tools/client-runtime/mtalk/fleetMachines";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { cn } from "../../lib/utils";
import { machineLoad } from "./machineLoadAtom";

type GT = ReturnType<typeof useGT>;
type ConnectedMachineLoadTone = Exclude<MachineLoadTone, "offline">;

export const MACHINE_LOAD_DOT_CLASS: Record<ConnectedMachineLoadTone, string> = {
  idle: "bg-success",
  active: "bg-info",
  busy: "bg-warning",
  severe: "bg-error",
};

const PILL_TONE_CLASS: Record<ConnectedMachineLoadTone, string> = {
  idle: "text-muted-foreground",
  active: "text-foreground/80",
  busy: "bg-warning/15 text-warning-foreground font-medium",
  severe: "bg-error/15 text-error-foreground font-medium",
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

export function formatMachineLoadActivity(gt: GT, load: MachineLoad): string | null {
  if (load.tone === "offline") return null;
  if (load.activeThreads === 0) {
    return gt({ context: "machine load when no threads are running" })`Idle`;
  }
  return gt({ context: "count of active running threads on a machine" })`${{
    count: load.activeThreads,
  }} running`;
}

export function formatMachineLoadSummary(gt: GT, load: MachineLoad): string | null {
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

export function useMachineLoadSummary(
  environmentId: EnvironmentId | null | undefined,
): string | null {
  const gt = useGT();
  const load = useAtomValue(machineLoad.loadAtom(environmentId));
  return formatMachineLoadSummary(gt, load);
}

export function MachineLoadDot({
  environmentId,
  className,
}: {
  readonly environmentId: EnvironmentId | null | undefined;
  readonly className?: string;
}) {
  const load = useAtomValue(machineLoad.loadAtom(environmentId));
  if (load.tone === "offline") return null;
  return (
    <span
      aria-hidden
      data-machine-load-tone={load.tone}
      className={cn("size-1.5 shrink-0 rounded-full", MACHINE_LOAD_DOT_CLASS[load.tone], className)}
    />
  );
}

export function MachineLoadPill({
  environmentId,
  className,
}: {
  readonly environmentId: EnvironmentId | null | undefined;
  readonly className?: string;
}) {
  const gt = useGT();
  const load = useAtomValue(machineLoad.loadAtom(environmentId));
  const summary = formatMachineLoadSummary(gt, load);
  if (load.tone === "offline" || summary === null) return null;

  return (
    <SharedTooltipTrigger
      render={
        <span
          aria-hidden
          data-machine-load-tone={load.tone}
          data-machine-load-summary={summary}
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-2xs leading-none tabular-nums",
            PILL_TONE_CLASS[load.tone],
            className,
          )}
        />
      }
      label={summary}
    >
      <span className={cn("size-1.5 shrink-0 rounded-full", MACHINE_LOAD_DOT_CLASS[load.tone])} />
      <span>{load.activeThreads}</span>
    </SharedTooltipTrigger>
  );
}
