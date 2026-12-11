import {
  HOST_PRESSURE_KINDS,
  type EnvironmentId,
  type HostDiskSnapshot,
  type HostPressure,
  type HostPressureKind,
  type HostPressureLevel,
  type HostResourcesSnapshot,
  type OrchestrationV2ThreadShell,
  worstHostPressureLevel,
} from "@t3tools/contracts";
import { backgroundWorkNeedsUserAction } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { mFallback, msg, type M } from "gt-i18n";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { shellRuntime, threadRuntimeIsActive } from "../state/models.ts";

export const percentOf = (fraction: number) => Math.round(Math.max(0, Math.min(1, fraction)) * 100);

const percentUsed = (used: number, total: number) => (total > 0 ? percentOf(used / total) : 0);

const WINDOWS_DRIVE_ROOT = /^([A-Za-z]):\\?$/;

function formatHostDiskName(disk: Pick<HostDiskSnapshot, "mount" | "label">): string {
  const driveMatch = WINDOWS_DRIVE_ROOT.exec(disk.mount);
  if (driveMatch) {
    const drive = `${driveMatch[1]!.toUpperCase()}:`;
    return disk.label ? `${disk.label} (${drive})` : drive;
  }
  return disk.label ?? disk.mount;
}

export interface HostDiskEntry {
  readonly mount: string;
  readonly displayName: string;
  readonly freeBytes: number;
  readonly usedBytes: number;
  readonly totalBytes: number;
  readonly usedPercent: number;
  readonly isT3Storage: boolean;
}

export interface HostStorageSummary {
  /** Volume shown by the Disk gauge: mTalk's active volume, or local host totals if that path was unreadable. */
  readonly primary: {
    readonly freeBytes: number;
    readonly usedBytes: number;
    readonly totalBytes: number;
    readonly usedPercent: number;
  };
  readonly primarySource: "t3" | "disks";
  /** All mounted local disks reported by the server, sorted with mTalk storage first. */
  readonly disks: ReadonlyArray<HostDiskEntry>;
  readonly totalAllBytes: number;
  readonly freeAllBytes: number;
  readonly usedAllBytes: number;
  readonly allUsedPercent: number;
}

export function summarizeHostStorage(
  snapshot: Pick<HostResourcesSnapshot, "diskFreeBytes" | "diskTotalBytes" | "disks">,
): HostStorageSummary | null {
  const disks: Array<HostDiskEntry> = [];
  let totalAllBytes = 0;
  let freeAllBytes = 0;
  for (const entry of snapshot.disks ?? []) {
    if (entry.totalBytes <= 0) continue;
    const freeBytes = Math.min(entry.totalBytes, Math.max(0, entry.freeBytes));
    const usedBytes = entry.totalBytes - freeBytes;
    totalAllBytes += entry.totalBytes;
    freeAllBytes += freeBytes;
    disks.push({
      mount: entry.mount,
      displayName: formatHostDiskName(entry),
      freeBytes,
      usedBytes,
      totalBytes: entry.totalBytes,
      usedPercent: percentUsed(usedBytes, entry.totalBytes),
      isT3Storage: entry.isT3Storage === true,
    });
  }
  const usedAllBytes = Math.max(0, totalAllBytes - freeAllBytes);
  const allUsedPercent = percentUsed(usedAllBytes, totalAllBytes);

  const diskFree = snapshot.diskFreeBytes ?? null;
  const diskTotal = snapshot.diskTotalBytes ?? null;
  if (diskFree !== null && diskTotal !== null && diskTotal > 0) {
    const primaryFree = Math.min(diskTotal, Math.max(0, diskFree));
    const primaryUsed = diskTotal - primaryFree;
    return {
      primary: {
        freeBytes: primaryFree,
        usedBytes: primaryUsed,
        totalBytes: diskTotal,
        usedPercent: percentUsed(primaryUsed, diskTotal),
      },
      primarySource: "t3",
      disks,
      totalAllBytes,
      freeAllBytes,
      usedAllBytes,
      allUsedPercent,
    };
  }

  if (disks.length > 0 && totalAllBytes > 0) {
    return {
      primary: {
        freeBytes: freeAllBytes,
        usedBytes: usedAllBytes,
        totalBytes: totalAllBytes,
        usedPercent: allUsedPercent,
      },
      primarySource: "disks",
      disks,
      totalAllBytes,
      freeAllBytes,
      usedAllBytes,
      allUsedPercent,
    };
  }

  return null;
}

export function formatCompactBytes(bytes: number): string {
  const safe = Math.max(0, bytes);
  if (Math.round(safe) < 1_024) return `${Math.round(safe)} B`;
  const units = ["KB", "MB", "GB", "TB"] as const;
  let value = safe / 1_024;
  let unitIndex = 0;
  const round = (n: number) => (n < 10 ? Math.round(n * 10) / 10 : Math.round(n));
  let rounded = round(value);
  while (rounded >= 1_024 && unitIndex < units.length - 1) {
    value /= 1_024;
    unitIndex += 1;
    rounded = round(value);
  }
  const formatted = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  return `${formatted} ${units[unitIndex]}`;
}

export type StrainTone = "warn" | "out" | null;
export type MachineLoadTone = "idle" | "active" | "busy" | "severe" | "offline";

export const BUSY_ACTIVE_THREADS_THRESHOLD = 3;

export interface MachineLoadPressureItem {
  readonly kind: HostPressureKind;
  readonly level: Exclude<HostPressureLevel, "none">;
}

export interface MachineLoad {
  readonly tone: MachineLoadTone;
  readonly activeThreads: number;
  readonly worstPressure: HostPressureLevel;
  /** Pressured kinds ordered severe first, then in `HOST_PRESSURE_KINDS` order. */
  readonly pressuredKinds: ReadonlyArray<MachineLoadPressureItem>;
  /** True when the host advertises pressure telemetry or sent a sample. */
  readonly pressureKnown: boolean;
}

const EMPTY_PRESSURED_KINDS: ReadonlyArray<MachineLoadPressureItem> = Object.freeze([]);

function activeBackgroundWorkOnHost(
  tasks: OrchestrationV2ThreadShell["pendingBackgroundTasks"],
): boolean {
  if (tasks === undefined || tasks.length === 0) return false;
  return tasks.some(
    (task) =>
      task.kind === "background_task" ||
      (task.kind === "command" && task.awaited === true) ||
      // App-owned subagents have their own thread shell on whichever host runs them.
      (task.kind === "subagent" && task.childThreadId == null),
  );
}

/**
 * Whether a thread shell is actively running work on its own host right now.
 * Excludes archived/deleted threads, threads paused waiting on the user or another thread,
 * and passive monitors such as PR watches.
 */
export function isMachineThreadRunning(thread: OrchestrationV2ThreadShell): boolean {
  if (thread.archivedAt !== null || thread.deletedAt !== null) return false;
  if (thread.blockedOnThreadWait === true) return false;
  if (
    thread.pendingRuntimeRequest !== null &&
    thread.pendingRuntimeRequest.kind !== "auth_refresh" &&
    thread.pendingRuntimeRequest.blocking !== false
  ) {
    return false;
  }
  if (backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? [])) return false;
  if (activeBackgroundWorkOnHost(thread.pendingBackgroundTasks)) return true;
  const runtime = shellRuntime(thread);
  if (runtime === null) return false;
  return threadRuntimeIsActive(runtime);
}

export function countActiveMachineThreads(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): number {
  let count = 0;
  for (const thread of threads) {
    if (isMachineThreadRunning(thread)) count += 1;
  }
  return count;
}

/** Combine active running thread count and host pressure into one per-machine load state. */
export function deriveMachineLoad(input: {
  readonly connected: boolean;
  readonly activeThreads: number;
  readonly pressure: HostPressure | undefined;
  readonly supportsHostPressure: boolean;
}): MachineLoad {
  if (!input.connected) {
    return {
      tone: "offline",
      activeThreads: 0,
      worstPressure: "none",
      pressuredKinds: EMPTY_PRESSURED_KINDS,
      pressureKnown: false,
    };
  }
  const activeThreads = Math.max(0, Math.floor(input.activeThreads));
  const pressure = input.pressure;
  const pressureKnown = pressure !== undefined || input.supportsHostPressure;
  const worstPressure = pressure === undefined ? "none" : worstHostPressureLevel(pressure);
  const severeKinds: Array<MachineLoadPressureItem> = [];
  const elevatedKinds: Array<MachineLoadPressureItem> = [];
  if (pressure !== undefined) {
    for (const kind of HOST_PRESSURE_KINDS) {
      const level = pressure[kind];
      if (level === "severe") severeKinds.push({ kind, level });
      else if (level === "elevated") elevatedKinds.push({ kind, level });
    }
  }
  const pressuredKinds =
    severeKinds.length === 0 && elevatedKinds.length === 0
      ? EMPTY_PRESSURED_KINDS
      : [...severeKinds, ...elevatedKinds];

  const tone: MachineLoadTone =
    worstPressure === "severe"
      ? "severe"
      : worstPressure === "elevated" || activeThreads >= BUSY_ACTIVE_THREADS_THRESHOLD
        ? "busy"
        : activeThreads >= 1
          ? "active"
          : "idle";

  return {
    tone,
    activeThreads,
    worstPressure,
    pressuredKinds,
    pressureKnown,
  };
}

export function sameMachineLoad(a: MachineLoad, b: MachineLoad): boolean {
  return (
    a.tone === b.tone &&
    a.activeThreads === b.activeThreads &&
    a.worstPressure === b.worstPressure &&
    a.pressureKnown === b.pressureKnown &&
    a.pressuredKinds.length === b.pressuredKinds.length &&
    a.pressuredKinds.every(
      (item, index) =>
        item.kind === b.pressuredKinds[index]?.kind &&
        item.level === b.pressuredKinds[index]?.level,
    )
  );
}

export const OFFLINE_MACHINE_LOAD: MachineLoad = Object.freeze({
  tone: "offline",
  activeThreads: 0,
  worstPressure: "none",
  pressuredKinds: EMPTY_PRESSURED_KINDS,
  pressureKnown: false,
});

export interface MachineLoadServerConfig {
  readonly hostPressure?: HostPressure | undefined;
  readonly environment: {
    readonly capabilities: {
      readonly hostPressure?: boolean | undefined;
    };
  };
}

export function createMachineLoadAtoms(input: {
  readonly connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
  readonly environmentThreadsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<OrchestrationV2ThreadShell>>;
  readonly serverConfigValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<MachineLoadServerConfig | null>;
}) {
  const emptyLoadAtom = Atom.make<MachineLoad>(OFFLINE_MACHINE_LOAD).pipe(
    Atom.withLabel("machine-load:empty"),
  );
  const emptyActiveThreadCountAtom = Atom.make(0).pipe(
    Atom.withLabel("machine-active-thread-count:empty"),
  );

  const activeThreadCountByIdAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      countActiveMachineThreads(get(input.environmentThreadsAtom(environmentId))),
    ).pipe(Atom.withLabel(`machine-active-thread-count:${environmentId}`)),
  );

  const loadByIdAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): MachineLoad => {
      if (get(input.connectionPhaseAtom(environmentId)) !== "connected") {
        const previous = Option.getOrNull(get.self<MachineLoad>());
        return previous !== null && sameMachineLoad(previous, OFFLINE_MACHINE_LOAD)
          ? previous
          : OFFLINE_MACHINE_LOAD;
      }
      const activeThreads = get(activeThreadCountByIdAtom(environmentId));
      const config = get(input.serverConfigValueAtom(environmentId));
      const next = deriveMachineLoad({
        connected: true,
        activeThreads,
        pressure: config?.hostPressure,
        supportsHostPressure: config?.environment.capabilities.hostPressure === true,
      });
      const previous = Option.getOrNull(get.self<MachineLoad>());
      return previous !== null && sameMachineLoad(previous, next) ? previous : next;
    }).pipe(Atom.withLabel(`machine-load:${environmentId}`)),
  );

  const activeThreadCountAtom = (environmentId: EnvironmentId | null | undefined) =>
    environmentId == null ? emptyActiveThreadCountAtom : activeThreadCountByIdAtom(environmentId);

  const loadAtom = (environmentId: EnvironmentId | null | undefined) =>
    environmentId == null ? emptyLoadAtom : loadByIdAtom(environmentId);

  return {
    activeThreadCountAtom,
    loadAtom,
  };
}

function formatMachineLoadPressureItem(item: MachineLoadPressureItem, resolve: M): string {
  if (item.level === "severe") {
    switch (item.kind) {
      case "cpu":
        return resolve(msg({ context: "severe machine pressure summary" })`CPU overloaded`);
      case "memory":
        return resolve(msg({ context: "severe machine pressure summary" })`Low memory`);
      case "disk":
        return resolve(msg({ context: "severe machine pressure summary" })`Disk almost full`);
      case "io":
        return resolve(msg({ context: "severe machine pressure summary" })`Disk I/O stalled`);
    }
  }
  switch (item.kind) {
    case "cpu":
      return resolve(msg({ context: "elevated machine pressure summary" })`CPU elevated`);
    case "memory":
      return resolve(msg({ context: "elevated machine pressure summary" })`Memory elevated`);
    case "disk":
      return resolve(msg({ context: "elevated machine pressure summary" })`Disk low`);
    case "io":
      return resolve(msg({ context: "elevated machine pressure summary" })`Disk I/O elevated`);
  }
}

export function formatMachineLoadActivity(
  load: MachineLoad,
  resolve: M = mFallback,
): string | null {
  if (load.tone === "offline") return null;
  if (load.activeThreads === 0) {
    return resolve(msg({ context: "machine load when no threads are running" })`Idle`);
  }
  return resolve(
    msg({ context: "count of active running threads on a machine" })`${{
      count: load.activeThreads,
    }} running`,
  );
}

export function formatMachineLoadSummary(load: MachineLoad, resolve: M = mFallback): string | null {
  if (load.tone === "offline") return null;
  const parts: Array<string> = [];
  if (load.activeThreads > 0) {
    parts.push(
      resolve(
        msg({ context: "count of active running threads on a machine" })`${{
          count: load.activeThreads,
        }} running`,
      ),
    );
  }
  for (const item of load.pressuredKinds) {
    parts.push(formatMachineLoadPressureItem(item, resolve));
  }
  if (parts.length === 0) {
    return resolve(msg({ context: "machine load when no threads are running" })`Idle`);
  }
  if (load.pressuredKinds.length === 0 && load.pressureKnown) {
    parts.push(resolve(msg({ context: "machine pressure is normal" })`Calm`));
  }
  return parts.join(" · ");
}

function strainToneOf(level: HostPressureLevel | undefined): StrainTone {
  return level === "severe" ? "out" : level === "elevated" ? "warn" : null;
}

export interface FleetMachineReading {
  readonly cpu: {
    readonly percent: number | null;
    readonly count: number | null;
    readonly tone: StrainTone;
    readonly cpuPressured: boolean;
    readonly ioPressured: boolean;
  };
  readonly memory: {
    readonly percent: number | null;
    readonly usedBytes: number | null;
    readonly totalBytes: number | null;
    readonly tone: StrainTone;
  };
  readonly disk: {
    readonly percent: number | null;
    readonly freeBytes: number | null;
    readonly totalBytes: number | null;
    readonly storage: HostStorageSummary | null;
    readonly warningFreeBytes: number | null;
    readonly tone: StrainTone;
  };
}

/** Derive a machine row's cells and strain tones from its connection state, live snapshot and pressure. */
export function deriveFleetMachineReading(input: {
  readonly connected: boolean;
  readonly snapshot: HostResourcesSnapshot | null;
  readonly pressure: HostPressure | undefined;
  readonly supportsHostPressure: boolean;
}): FleetMachineReading {
  if (!input.connected) {
    return {
      cpu: { percent: null, count: null, tone: null, cpuPressured: false, ioPressured: false },
      memory: { percent: null, usedBytes: null, totalBytes: null, tone: null },
      disk: {
        percent: null,
        freeBytes: null,
        totalBytes: null,
        storage: null,
        warningFreeBytes: null,
        tone: null,
      },
    };
  }

  const { snapshot, pressure } = input;
  const cpuTone =
    pressure === undefined
      ? null
      : strainToneOf(worstHostPressureLevel({ ...pressure, memory: "none", disk: "none" }));
  const memoryUsed =
    snapshot !== null && snapshot.totalMemoryBytes > 0
      ? Math.max(0, snapshot.totalMemoryBytes - snapshot.availableMemoryBytes)
      : null;
  const memoryTotal =
    snapshot !== null && snapshot.totalMemoryBytes > 0 ? snapshot.totalMemoryBytes : null;
  const storage = snapshot !== null ? summarizeHostStorage(snapshot) : null;
  const warningFreeBytes =
    storage === null
      ? (pressure?.diskFreeBytes ?? null)
      : storage.primarySource === "t3"
        ? pressure?.diskFreeBytes != null
          ? Math.min(storage.primary.freeBytes, pressure.diskFreeBytes)
          : storage.primary.freeBytes
        : (pressure?.diskFreeBytes ?? null);

  return {
    cpu: {
      percent:
        snapshot !== null && snapshot.cpuUtilization !== null
          ? percentOf(snapshot.cpuUtilization)
          : null,
      count: snapshot?.cpuCount ?? null,
      tone: cpuTone,
      cpuPressured: pressure !== undefined && pressure.cpu !== "none",
      ioPressured: pressure !== undefined && pressure.io !== "none",
    },
    memory: {
      percent:
        memoryUsed !== null && memoryTotal !== null ? percentOf(memoryUsed / memoryTotal) : null,
      usedBytes: memoryUsed,
      totalBytes: memoryTotal,
      tone: strainToneOf(pressure?.memory),
    },
    disk: {
      percent: storage?.primary.usedPercent ?? null,
      freeBytes: storage?.primary.freeBytes ?? null,
      totalBytes: storage?.primary.totalBytes ?? null,
      storage,
      warningFreeBytes,
      tone: strainToneOf(pressure?.disk),
    },
  };
}

/** Active thread's machine first (when chosen), then the rest alphabetically by label. */
export function sortFleetMachines<
  T extends { readonly environmentId: EnvironmentId; readonly label: string },
>(machines: readonly T[], activeEnvironmentId: EnvironmentId | null): T[] {
  return [...machines].sort((a, b) => {
    if (activeEnvironmentId !== null) {
      const aHere = a.environmentId === activeEnvironmentId ? 0 : 1;
      const bHere = b.environmentId === activeEnvironmentId ? 0 : 1;
      if (aHere !== bHere) return aHere - bHere;
    }
    return (
      a.label.localeCompare(b.label, undefined, { sensitivity: "base" }) ||
      a.environmentId.localeCompare(b.environmentId)
    );
  });
}
