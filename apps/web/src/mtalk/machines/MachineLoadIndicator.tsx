import { useAtomValue } from "@effect/atom-react";
import {
  formatMachineLoadActivity,
  formatMachineLoadSummary,
  type MachineLoad,
  type MachineLoadTone,
} from "@t3tools/client-runtime/mtalk/fleetMachines";
import type { EnvironmentId } from "@t3tools/contracts";
import { useMessages } from "gt-react";

import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { cn } from "../../lib/utils";
import { machineLoad } from "./machineLoadAtom";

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

export function useMachineLoad(environmentId: EnvironmentId | null | undefined): {
  readonly load: MachineLoad;
  readonly summary: string | null;
  readonly activity: string | null;
} {
  const m = useMessages();
  const load = useAtomValue(machineLoad.loadAtom(environmentId));
  return {
    load,
    summary: formatMachineLoadSummary(load, m),
    activity: formatMachineLoadActivity(load, m),
  };
}

export function useMachineLoadSummary(
  environmentId: EnvironmentId | null | undefined,
): string | null {
  return useMachineLoad(environmentId).summary;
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
  srSummary = true,
  className,
}: {
  readonly environmentId: EnvironmentId | null | undefined;
  /** Set false inside option/menuitem elements that expose the summary via `aria-description`. */
  readonly srSummary?: boolean;
  readonly className?: string;
}) {
  const { load, summary } = useMachineLoad(environmentId);
  if (load.tone === "offline" || summary === null) return null;

  return (
    <SharedTooltipTrigger
      render={
        <span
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
      <span
        aria-hidden
        className={cn("size-1.5 shrink-0 rounded-full", MACHINE_LOAD_DOT_CLASS[load.tone])}
      />
      <span aria-hidden>{load.activeThreads}</span>
      {srSummary ? <span className="sr-only">{summary}</span> : null}
    </SharedTooltipTrigger>
  );
}
