import {
  CALM_HOST_PRESSURE,
  EnvironmentId,
  type HostPressure,
  type HostResourcesSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveFleetMachineReading,
  formatCompactBytes,
  machineDotTone,
  sortFleetMachines,
} from "./fleetMachines.ts";

const GIB = 1024 ** 3;
const TIB = 1024 ** 4;

const snapshot = (overrides: Partial<HostResourcesSnapshot> = {}): HostResourcesSnapshot => ({
  sampledAt: 1_000,
  cpuUtilization: 0.18,
  cpuCount: 12,
  availableMemoryBytes: 18 * GIB,
  totalMemoryBytes: 64 * GIB,
  diskFreeBytes: 178 * GIB,
  diskTotalBytes: 500 * GIB,
  ...overrides,
});

const pressure = (overrides: Partial<HostPressure> = {}): HostPressure => ({
  ...CALM_HOST_PRESSURE,
  ...overrides,
});

describe("deriveFleetMachineReading", () => {
  it("stays neutral on high utilization when pressure is calm", () => {
    const reading = deriveFleetMachineReading({
      connected: true,
      snapshot: snapshot({
        cpuUtilization: 0.94,
        availableMemoryBytes: 4 * GIB,
        totalMemoryBytes: 64 * GIB,
        diskFreeBytes: 30 * GIB,
        diskTotalBytes: 500 * GIB,
      }),
      pressure: undefined,
      supportsHostPressure: true,
    });
    expect(reading.cpu).toEqual({
      percent: 94,
      count: 12,
      tone: null,
      cpuPressured: false,
      ioPressured: false,
    });
    expect(reading.memory).toMatchObject({ percent: 94, tone: null });
    expect(reading.disk).toMatchObject({ percent: 94, freeBytes: 30 * GIB, tone: null });
    expect(reading.dotTone).toBe("ok");
  });

  it("colours cells on pressure, carries io stalls on CPU, and picks the fuller disk warning", () => {
    const reading = deriveFleetMachineReading({
      connected: true,
      snapshot: snapshot({
        cpuUtilization: 0.25,
        diskFreeBytes: 200 * GIB,
        diskTotalBytes: 500 * GIB,
      }),
      pressure: pressure({
        io: "elevated",
        memory: "severe",
        disk: "severe",
        diskFreeBytes: 4 * GIB,
      }),
      supportsHostPressure: true,
    });
    expect(reading.cpu).toMatchObject({
      percent: 25,
      tone: "warn",
      cpuPressured: false,
      ioPressured: true,
    });
    expect(reading.memory.tone).toBe("out");
    expect(reading.disk).toMatchObject({
      percent: 60,
      freeBytes: 200 * GIB,
      warningFreeBytes: 4 * GIB,
      tone: "out",
    });
    expect(reading.dotTone).toBe("out");
  });

  it("ignores stale snapshot and pressure while not connected", () => {
    const reading = deriveFleetMachineReading({
      connected: false,
      snapshot: snapshot(),
      pressure: pressure({ memory: "severe", cpu: "elevated", disk: "severe" }),
      supportsHostPressure: true,
    });
    expect(reading.cpu).toEqual({
      percent: null,
      count: null,
      tone: null,
      cpuPressured: false,
      ioPressured: false,
    });
    expect(reading.memory).toEqual({
      percent: null,
      usedBytes: null,
      totalBytes: null,
      tone: null,
    });
    expect(reading.disk).toEqual({
      percent: null,
      freeBytes: null,
      totalBytes: null,
      storage: null,
      warningFreeBytes: null,
      tone: null,
    });
    expect(reading.dotTone).toBe("off");
  });

  it("keeps individual missing values null without dropping other readings", () => {
    const olderServer = deriveFleetMachineReading({
      connected: true,
      snapshot: {
        sampledAt: 1_000,
        cpuUtilization: null,
        cpuCount: 8,
        availableMemoryBytes: 16 * GIB,
        totalMemoryBytes: 32 * GIB,
      },
      pressure: undefined,
      supportsHostPressure: false,
    });
    expect(olderServer.cpu).toMatchObject({ percent: null, count: 8 });
    expect(olderServer.memory).toMatchObject({ percent: 50 });
    expect(olderServer.disk).toMatchObject({ percent: null, freeBytes: null });
    expect(olderServer.dotTone).toBe("off");
  });

  it("falls back to combined disks when primary mTalk storage fields are absent", () => {
    const reading = deriveFleetMachineReading({
      connected: true,
      snapshot: {
        sampledAt: 1_000,
        cpuUtilization: 0.1,
        cpuCount: 4,
        availableMemoryBytes: 8 * GIB,
        totalMemoryBytes: 16 * GIB,
        disks: [
          { mount: "/", freeBytes: 100 * GIB, totalBytes: 200 * GIB },
          { mount: "/data", freeBytes: 300 * GIB, totalBytes: 800 * GIB },
        ],
      },
      pressure: undefined,
      supportsHostPressure: true,
    });
    expect(reading.disk).toMatchObject({
      percent: 60,
      freeBytes: 400 * GIB,
      totalBytes: 1000 * GIB,
    });
  });
});

describe("machineDotTone", () => {
  it("distinguishes calm pressure-capable hosts from hosts that send no pressure", () => {
    expect(
      machineDotTone({ connected: true, pressure: undefined, supportsHostPressure: true }),
    ).toBe("ok");
    expect(
      machineDotTone({ connected: true, pressure: undefined, supportsHostPressure: false }),
    ).toBe("off");
    expect(
      machineDotTone({
        connected: true,
        pressure: pressure({ cpu: "elevated" }),
        supportsHostPressure: true,
      }),
    ).toBe("warn");
  });
});

describe("sortFleetMachines", () => {
  const entries = [
    { environmentId: EnvironmentId.make("studio"), label: "Studio" },
    { environmentId: EnvironmentId.make("imac"), label: "iMac" },
    { environmentId: EnvironmentId.make("mbp"), label: "M2 MacBook Pro" },
  ];

  it("places the active thread machine first and sorts the rest by name", () => {
    expect(
      sortFleetMachines(entries, EnvironmentId.make("studio")).map((entry) => entry.label),
    ).toEqual(["Studio", "iMac", "M2 MacBook Pro"]);
  });

  it("sorts purely by name when auto-balancing has not chosen a machine", () => {
    expect(sortFleetMachines(entries, null).map((entry) => entry.label)).toEqual([
      "iMac",
      "M2 MacBook Pro",
      "Studio",
    ]);
  });
});

describe("formatCompactBytes", () => {
  it("formats compact disk sizes with TB support and unit rollover", () => {
    expect(formatCompactBytes(512)).toBe("512 B");
    expect(formatCompactBytes(9 * GIB)).toBe("9 GB");
    expect(formatCompactBytes(9.4 * GIB)).toBe("9.4 GB");
    expect(formatCompactBytes(178 * GIB)).toBe("178 GB");
    expect(formatCompactBytes(1.2 * TIB)).toBe("1.2 TB");
    expect(formatCompactBytes(1023.9 * GIB)).toBe("1 TB");
  });
});
