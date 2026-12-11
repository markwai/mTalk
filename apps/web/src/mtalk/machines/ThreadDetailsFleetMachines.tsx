import { useAtomValue } from "@effect/atom-react";
import {
  connectionStatusText,
  connectionStatusTitle,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import {
  deriveFleetMachineReading,
  deriveMachineLoad,
  formatCompactBytes,
  type MachineLoad,
  type StrainTone,
} from "@t3tools/client-runtime/mtalk/fleetMachines";
import type { EnvironmentId, HostPressure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { part, plural, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { use } from "react";

import { HiddenThreadContext } from "../../components/chat/backgroundThread";
import {
  formatMachineLoadActivity,
  formatMachineLoadSummary,
  MACHINE_LOAD_DOT_CLASS,
} from "./MachineLoadIndicator";
import { machineLoad } from "./machineLoadAtom";
import { useDocumentVisible, useLiveHostResources } from "./useLiveHostResources";
import { EnvironmentName } from "../../components/EnvironmentName";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../components/ui/collapsible";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { formatBytes } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { environmentHostPressureAtom } from "../../state/presentation";

const COLLAPSED_KEY = "mtalk:thread-details-machines-collapsed";
const GRID = "grid grid-cols-[minmax(0,1fr)_1.9em_repeat(3,2.5em)_3.3em] items-center gap-x-1";

const CELL_FILL = {
  neutral: "bg-muted-foreground/28",
  warn: "bg-warning/45",
  out: "bg-error/55",
} as const;

export interface FleetMachineEntry {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly presentation: EnvironmentPresentation;
}

function strainTextClass(tone: StrainTone): string {
  return tone === "out" ? "text-error-foreground" : "text-warning-foreground";
}

function CollapsedMachineDot({
  machine,
  pressure,
}: {
  readonly machine: FleetMachineEntry;
  readonly pressure: HostPressure | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const activeThreads = useAtomValue(machineLoad.activeThreadCountAtom(machine.environmentId));
  const connected = machine.presentation.connection.phase === "connected";
  const supportsHostPressure =
    machine.presentation.serverConfig?.environment.capabilities.hostPressure === true;
  const load = deriveMachineLoad({
    connected,
    activeThreads,
    pressure,
    supportsHostPressure,
  });
  const summary = formatMachineLoadSummary(gt, load);
  const ariaLabel =
    !connected || summary === null
      ? gt`${{ name: machine.label }}: ${{ status: connectionStatusTitle(machine.presentation.connection, m) }}`
      : gt`${{ name: machine.label }}: ${{ summary }}`;
  const dotClass =
    load.tone === "offline" ? "border border-muted-foreground" : MACHINE_LOAD_DOT_CLASS[load.tone];

  return (
    <span role="img" aria-label={ariaLabel} className={cn("size-1.5 rounded-full", dotClass)} />
  );
}

/**
 * Collapsible fleet table under account usage: CPU, memory and disk for every enabled machine,
 * coloured only on host-reported pressure. Collapses to one dot per machine and stops polling.
 */
export function ThreadDetailsFleetMachines({
  machines,
  activeEnvironmentId,
}: {
  readonly machines: readonly FleetMachineEntry[];
  readonly activeEnvironmentId: EnvironmentId | null;
}) {
  const gt = useGT();
  const [collapsed, setCollapsed] = useLocalStorage(COLLAPSED_KEY, false, Schema.Boolean);
  const pressures = useAtomValue(environmentHostPressureAtom);
  const hiddenThread = use(HiddenThreadContext);
  const documentVisible = useDocumentVisible();
  if (machines.length === 0) return null;

  const open = !collapsed;
  const pollingActive = open && !hiddenThread && documentVisible;
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;

  return (
    <Collapsible open={open} onOpenChange={(nextOpen) => setCollapsed(!nextOpen)}>
      <div data-thread-details-fleet-machines>
        <h3 className="mt-1">
          <CollapsibleTrigger
            render={
              <button
                type="button"
                className={cn(
                  GRID,
                  "h-6 w-full cursor-pointer rounded-sm px-1 text-2xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                )}
              />
            }
          >
            <span className="flex min-w-0 items-center gap-1 font-semibold tracking-wider uppercase">
              <Chevron className="size-3 shrink-0" aria-hidden />
              <span className="truncate">{gt`Machines`}</span>
            </span>
            {open ? (
              <>
                <span aria-hidden className="truncate text-end text-3xs">
                  {gt({ context: "machine load column header for running threads" })`Run`}
                </span>
                <span aria-hidden className="truncate text-end text-3xs">
                  {gt({ context: "machine load column header" })`CPU`}
                </span>
                <span aria-hidden className="truncate text-end text-3xs">
                  {gt({ context: "machine load column header" })`Mem`}
                </span>
                <span aria-hidden className="truncate text-end text-3xs">
                  {gt({ context: "machine load column header" })`Disk`}
                </span>
                <span aria-hidden className="truncate text-end text-3xs">
                  {gt({ context: "machine load column header" })`Free`}
                </span>
              </>
            ) : (
              <span className="col-[2/-1] flex flex-wrap justify-end gap-0.5">
                {machines.map((machine) => (
                  <CollapsedMachineDot
                    key={machine.environmentId}
                    machine={machine}
                    pressure={pressures.get(machine.environmentId)}
                  />
                ))}
              </span>
            )}
          </CollapsibleTrigger>
        </h3>
        <CollapsiblePanel animate={false}>
          {open
            ? machines.map((machine) => (
                <MachineRow
                  key={machine.environmentId}
                  environmentId={machine.environmentId}
                  label={machine.label}
                  presentation={machine.presentation}
                  pressure={pressures.get(machine.environmentId)}
                  isActive={activeEnvironmentId === machine.environmentId}
                  pollingActive={pollingActive}
                />
              ))
            : null}
        </CollapsiblePanel>
      </div>
    </Collapsible>
  );
}

function MachineRow({
  environmentId,
  label,
  presentation,
  pressure,
  isActive,
  pollingActive,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly presentation: EnvironmentPresentation;
  readonly pressure: HostPressure | undefined;
  readonly isActive: boolean;
  readonly pollingActive: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const connected = presentation.connection.phase === "connected";
  const activeThreads = useAtomValue(machineLoad.activeThreadCountAtom(environmentId));
  const snapshot = useLiveHostResources(environmentId, {
    active: pollingActive,
    connected,
  });

  if (!connected) {
    const statusTitle = connectionStatusTitle(presentation.connection, m);
    const statusText = connectionStatusText(presentation.connection, m);
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <div
              role="group"
              tabIndex={0}
              aria-label={gt`${{ name: label }}: ${{ status: statusText }}`}
              className={cn(
                GRID,
                "h-5 cursor-default rounded-sm px-1 text-2xs outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              )}
            />
          }
        >
          <EnvironmentName
            environmentId={environmentId}
            label={label}
            labelClassName={cn("text-xs text-muted-foreground", isActive && "font-semibold")}
          />
          <span className="col-[2/-1] truncate text-end text-3xs text-muted-foreground">
            {statusTitle}
          </span>
        </TooltipTrigger>
        <TooltipPopup side="left" sideOffset={16}>
          <div className="flex flex-col gap-0.5">
            <EnvironmentName
              environmentId={environmentId}
              label={label}
              labelClassName="font-medium text-foreground"
            />
            <span className="text-muted-foreground">{statusText}</span>
          </div>
        </TooltipPopup>
      </Tooltip>
    );
  }

  const supportsHostPressure =
    presentation.serverConfig?.environment.capabilities.hostPressure === true;
  const load = deriveMachineLoad({
    connected,
    activeThreads,
    pressure,
    supportsHostPressure,
  });
  const activityLabel = formatMachineLoadActivity(gt, load);
  const reading = deriveFleetMachineReading({
    connected,
    snapshot,
    pressure,
    supportsHostPressure,
  });
  const freeLabel =
    reading.disk.freeBytes === null ? "–" : formatCompactBytes(reading.disk.freeBytes);

  const cpuStrain =
    reading.cpu.tone === null
      ? null
      : reading.cpu.cpuPressured && reading.cpu.ioPressured
        ? gt`Work waits for a free CPU or for the disk, so agents run slowly.`
        : reading.cpu.ioPressured
          ? gt`Work waits on disk reads and writes, so agents run slowly.`
          : gt`Work waits for a free CPU, so agents run slowly.`;
  const memoryStrain =
    reading.memory.tone === null ? null : gt`Agents keep waiting while the system frees up memory.`;
  const warningFree =
    reading.disk.warningFreeBytes === null ? null : formatBytes(reading.disk.warningFreeBytes);
  const diskStrain =
    reading.disk.tone === "out"
      ? warningFree !== null
        ? gt`Almost out of disk space · ${{ free: warningFree }} free where mTalk keeps its data and worktrees.`
        : gt`Almost out of disk space where mTalk keeps its data and worktrees.`
      : reading.disk.tone === "warn"
        ? warningFree !== null
          ? gt`Running low on disk space · ${{ free: warningFree }} free where mTalk keeps its data and worktrees.`
          : gt`Running low on disk space where mTalk keeps its data and worktrees.`
        : null;

  const storage = reading.disk.storage;
  const diskCount = storage?.disks.length ?? 0;
  const singleDiskMatchesGauge =
    storage !== null &&
    diskCount === 1 &&
    (storage.primarySource === "disks" ||
      (storage.disks[0]!.totalBytes === storage.primary.totalBytes &&
        storage.disks[0]!.freeBytes === storage.primary.freeBytes));
  const showDiskBreakdown =
    storage !== null && (diskCount > 1 || (diskCount === 1 && !singleDiskMatchesGauge));

  const cpuAria =
    reading.cpu.percent === null
      ? gt`CPU unavailable`
      : gt`CPU ${{ percent: reading.cpu.percent }}%`;
  const memAria =
    reading.memory.percent === null
      ? gt`Memory unavailable`
      : gt`Memory ${{ percent: reading.memory.percent }}%`;
  const diskAria =
    reading.disk.percent === null || reading.disk.freeBytes === null
      ? gt`Disk unavailable`
      : gt`Disk ${{ percent: reading.disk.percent }}%, ${{ free: freeLabel }} free`;
  const ariaLabel = [
    label,
    activityLabel,
    cpuAria,
    memAria,
    diskAria,
    cpuStrain,
    memoryStrain,
    diskStrain,
  ]
    .filter((partText): partText is string => Boolean(partText))
    .join(", ");

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            role="group"
            tabIndex={0}
            aria-label={ariaLabel}
            className={cn(
              GRID,
              "h-5 cursor-default rounded-sm px-1 text-2xs outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            )}
          />
        }
      >
        <EnvironmentName
          environmentId={environmentId}
          label={label}
          labelClassName={cn("text-xs text-foreground", isActive && "font-semibold")}
        />
        <RunCell load={load} />
        <Cell percent={reading.cpu.percent} tone={reading.cpu.tone} />
        <Cell percent={reading.memory.percent} tone={reading.memory.tone} />
        <Cell percent={reading.disk.percent} tone={reading.disk.tone} />
        <span
          className={cn(
            "text-end text-3xs whitespace-nowrap tabular-nums",
            reading.disk.tone === "out" ? "font-medium text-destructive" : "text-muted-foreground",
          )}
        >
          {freeLabel}
        </span>
      </TooltipTrigger>
      <TooltipPopup side="left" sideOffset={16}>
        <div className="flex flex-col gap-0.5">
          <EnvironmentName
            environmentId={environmentId}
            label={label}
            labelClassName="font-medium text-foreground"
          />
          {activityLabel ? (
            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
              {load.tone !== "offline" ? (
                <span
                  aria-hidden
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    MACHINE_LOAD_DOT_CLASS[load.tone],
                  )}
                />
              ) : null}
              <span>{activityLabel}</span>
            </span>
          ) : null}
          <span className="text-muted-foreground">
            {reading.cpu.percent !== null && reading.cpu.count !== null
              ? gt`CPU ${{ percent: reading.cpu.percent }}% of ${plural(
                  { count: reading.cpu.count },
                  {
                    one: part`${{ count: reading.cpu.count }} CPU`,
                    other: part`${{ count: reading.cpu.count }} CPUs`,
                  },
                )}`
              : reading.cpu.count !== null
                ? gt`CPU – of ${plural(
                    { count: reading.cpu.count },
                    {
                      one: part`${{ count: reading.cpu.count }} CPU`,
                      other: part`${{ count: reading.cpu.count }} CPUs`,
                    },
                  )}`
                : gt`CPU –`}
          </span>
          {cpuStrain ? (
            <span className={strainTextClass(reading.cpu.tone)}>{cpuStrain}</span>
          ) : null}
          <span className="text-muted-foreground">
            {reading.memory.usedBytes !== null && reading.memory.totalBytes !== null
              ? gt`Memory ${{ used: formatBytes(reading.memory.usedBytes) }} / ${{ total: formatBytes(reading.memory.totalBytes) }}`
              : gt`Memory –`}
          </span>
          {memoryStrain ? (
            <span className={strainTextClass(reading.memory.tone)}>{memoryStrain}</span>
          ) : null}
          <span className="text-muted-foreground">
            {storage !== null
              ? gt`Disk ${{ free: formatBytes(storage.primary.freeBytes) }} free of ${{ total: formatBytes(storage.primary.totalBytes) }}`
              : gt`Disk –`}
          </span>
          {diskStrain ? (
            <span className={strainTextClass(reading.disk.tone)}>{diskStrain}</span>
          ) : null}
          {showDiskBreakdown ? (
            <div className="mt-1 grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-x-2.5 gap-y-0.5 border-t border-border/60 pt-1 tabular-nums">
              {storage.disks.map((disk) => (
                <div key={disk.mount} className="col-span-3 grid grid-cols-subgrid items-baseline">
                  <span className="flex min-w-0 items-baseline gap-1">
                    <span className="truncate text-foreground">{disk.displayName}</span>
                    {disk.isT3Storage ? (
                      <span className="shrink-0 text-3xs text-muted-foreground">mTalk</span>
                    ) : null}
                  </span>
                  <span className="whitespace-nowrap text-end text-foreground/80">
                    {gt`${{ free: formatBytes(disk.freeBytes) }} free / ${{ total: formatBytes(disk.totalBytes) }}`}
                  </span>
                  <span className="whitespace-nowrap text-end text-muted-foreground">
                    {`${disk.usedPercent}%`}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

function RunCell({ load }: { readonly load: MachineLoad }) {
  if (load.tone === "offline") {
    return <span className="text-end text-3xs text-muted-foreground tabular-nums">–</span>;
  }
  const textClass =
    load.tone === "severe"
      ? "font-semibold text-error-foreground"
      : load.tone === "busy"
        ? "font-semibold text-warning-foreground"
        : load.tone === "active"
          ? "text-foreground"
          : "text-muted-foreground";
  return (
    <span
      className={cn("inline-flex items-center justify-end gap-1 text-3xs tabular-nums", textClass)}
    >
      <span
        aria-hidden
        className={cn("size-1.5 shrink-0 rounded-full", MACHINE_LOAD_DOT_CLASS[load.tone])}
      />
      <span>{load.activeThreads}</span>
    </span>
  );
}

function Cell({ percent, tone }: { readonly percent: number | null; readonly tone: StrainTone }) {
  const fill = percent === null ? 0 : Math.max(0, Math.min(100, percent));
  return (
    <span className="relative h-3.5 overflow-hidden rounded-xs bg-muted-foreground/15 text-end leading-3.5 tabular-nums">
      {percent !== null ? (
        <span
          aria-hidden
          className={cn(
            "absolute inset-y-0 start-0",
            tone === null ? CELL_FILL.neutral : CELL_FILL[tone],
          )}
          style={{ width: `${fill}%` }}
        />
      ) : null}
      <span
        className={cn(
          "relative pe-0.5",
          percent === null ? "text-muted-foreground" : "text-foreground",
          tone !== null && "font-semibold",
        )}
      >
        {percent === null ? "–" : percent}
      </span>
    </span>
  );
}
