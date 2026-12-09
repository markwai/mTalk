import {
  type EnvironmentId,
  type HostDiskSnapshot,
  type HostPressure,
  type HostPressureLevel,
  type HostResourcesSnapshot,
  worstHostPressureLevel,
} from "@t3tools/contracts";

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
export type MachineDotTone = "ok" | "warn" | "out" | "off";

export function strainToneOf(level: HostPressureLevel | undefined): StrainTone {
  return level === "severe" ? "out" : level === "elevated" ? "warn" : null;
}

export function machineDotTone(input: {
  readonly connected: boolean;
  readonly pressure: HostPressure | undefined;
  readonly supportsHostPressure: boolean;
}): MachineDotTone {
  if (!input.connected) return "off";
  if (input.pressure === undefined) {
    // ServerConfigProjection strips calm pressure; only servers advertising the capability read calm.
    return input.supportsHostPressure ? "ok" : "off";
  }
  const worst = worstHostPressureLevel(input.pressure);
  return worst === "severe" ? "out" : worst === "elevated" ? "warn" : "ok";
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
  readonly dotTone: MachineDotTone;
}

/** Derive a machine row's cells and strain tones from its connection state, live snapshot and pressure. */
export function deriveFleetMachineReading(input: {
  readonly connected: boolean;
  readonly snapshot: HostResourcesSnapshot | null;
  readonly pressure: HostPressure | undefined;
  readonly supportsHostPressure: boolean;
}): FleetMachineReading {
  const dotTone = machineDotTone(input);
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
      dotTone,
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
    dotTone,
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
