import {
  CALM_HOST_PRESSURE,
  EnvironmentId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type HostPressure,
  type HostResourcesSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { v2Now, v2ThreadShell } from "../state/orchestrationV2TestFixtures.ts";
import {
  countActiveMachineThreads,
  createMachineLoadAtoms,
  deriveFleetMachineReading,
  deriveMachineLoad,
  formatCompactBytes,
  formatMachineLoadSummary,
  isMachineThreadRunning,
  sameMachineLoad,
  sortFleetMachines,
  type MachineLoadServerConfig,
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

const shell = (
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  ...v2ThreadShell,
  latestRunId: RunId.make("run-1"),
  activeRunId: RunId.make("run-1"),
  status: "running",
  ...overrides,
});

describe("countActiveMachineThreads", () => {
  it("counts active runs and local background tasks while excluding paused, waiting, and passive rows", () => {
    const running = shell({ id: ThreadId.make("t-run"), status: "running" });
    const preparing = shell({ id: ThreadId.make("t-prep"), status: "preparing" });
    const nonblockingQuestion = shell({
      id: ThreadId.make("t-async-q"),
      status: "running",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-async"),
        kind: "user_input",
        blocking: false,
        createdAt: v2Now,
      },
    });
    const providerSubagent = shell({
      id: ThreadId.make("t-provider-subagent"),
      activeRunId: null,
      status: "completed",
      pendingBackgroundTasks: [{ taskId: "sub-1", kind: "subagent" }],
    });
    const failedWithSurvivingCommand = shell({
      id: ThreadId.make("t-failed-cmd"),
      activeRunId: null,
      status: "failed",
      pendingBackgroundTasks: [{ taskId: "cmd-2", kind: "command", awaited: true }],
    });
    const awaitedCommand = shell({
      id: ThreadId.make("t-cmd"),
      activeRunId: null,
      status: "completed",
      pendingBackgroundTasks: [{ taskId: "cmd-1", kind: "command", awaited: true }],
    });

    const completed = shell({
      id: ThreadId.make("t-done"),
      activeRunId: null,
      status: "completed",
    });
    const archived = shell({ id: ThreadId.make("t-arch"), archivedAt: v2Now });
    const deleted = shell({ id: ThreadId.make("t-del"), deletedAt: v2Now });
    const blockedOnWait = shell({ id: ThreadId.make("t-wait"), blockedOnThreadWait: true });
    const waitingApproval = shell({
      id: ThreadId.make("t-approval"),
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-1"),
        kind: "command",
        createdAt: v2Now,
      },
    });
    const waitingInput = shell({
      id: ThreadId.make("t-input"),
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-2"),
        kind: "user_input",
        createdAt: v2Now,
      },
    });
    const appOwnedSubagentParent = shell({
      id: ThreadId.make("t-parent-wait-subagent"),
      activeRunId: null,
      status: "completed",
      pendingBackgroundTasks: [
        {
          taskId: "sub-2",
          kind: "subagent",
          childThreadId: ThreadId.make("t-child"),
        },
      ],
    });
    const prWatchMonitor = shell({
      id: ThreadId.make("t-pr-watch"),
      activeRunId: null,
      status: "completed",
      pendingBackgroundTasks: [
        {
          taskId: "pull-request-watch:github.com/org/repo#1",
          kind: "monitor",
          awaited: true,
        },
      ],
    });

    expect(isMachineThreadRunning(running)).toBe(true);
    expect(isMachineThreadRunning(preparing)).toBe(true);
    expect(isMachineThreadRunning(nonblockingQuestion)).toBe(true);
    expect(isMachineThreadRunning(providerSubagent)).toBe(true);
    expect(isMachineThreadRunning(failedWithSurvivingCommand)).toBe(true);
    expect(isMachineThreadRunning(awaitedCommand)).toBe(true);

    expect(isMachineThreadRunning(completed)).toBe(false);
    expect(isMachineThreadRunning(archived)).toBe(false);
    expect(isMachineThreadRunning(deleted)).toBe(false);
    expect(isMachineThreadRunning(blockedOnWait)).toBe(false);
    expect(isMachineThreadRunning(waitingApproval)).toBe(false);
    expect(isMachineThreadRunning(waitingInput)).toBe(false);
    expect(isMachineThreadRunning(appOwnedSubagentParent)).toBe(false);
    expect(isMachineThreadRunning(prWatchMonitor)).toBe(false);

    expect(
      countActiveMachineThreads([
        running,
        preparing,
        nonblockingQuestion,
        providerSubagent,
        failedWithSurvivingCommand,
        awaitedCommand,
        completed,
        archived,
        deleted,
        blockedOnWait,
        waitingApproval,
        waitingInput,
        appOwnedSubagentParent,
        prWatchMonitor,
      ]),
    ).toBe(6);
  });
});

describe("deriveMachineLoad", () => {
  it("reports offline without fake idle counts when disconnected", () => {
    const load = deriveMachineLoad({
      connected: false,
      activeThreads: 4,
      pressure: pressure({ cpu: "severe", memory: "elevated" }),
      supportsHostPressure: true,
    });
    expect(load).toEqual({
      tone: "offline",
      activeThreads: 0,
      worstPressure: "none",
      pressuredKinds: [],
      pressureKnown: false,
    });
  });

  it("maps calm thread counts to idle, active, and busy tones", () => {
    expect(
      deriveMachineLoad({
        connected: true,
        activeThreads: 0,
        pressure: undefined,
        supportsHostPressure: true,
      }),
    ).toEqual({
      tone: "idle",
      activeThreads: 0,
      worstPressure: "none",
      pressuredKinds: [],
      pressureKnown: true,
    });

    expect(
      deriveMachineLoad({
        connected: true,
        activeThreads: 2,
        pressure: undefined,
        supportsHostPressure: false,
      }),
    ).toEqual({
      tone: "active",
      activeThreads: 2,
      worstPressure: "none",
      pressuredKinds: [],
      pressureKnown: false,
    });

    expect(
      deriveMachineLoad({
        connected: true,
        activeThreads: 3,
        pressure: undefined,
        supportsHostPressure: true,
      }).tone,
    ).toBe("busy");
  });

  it("elevates tone on pressure even with zero threads and orders severe kinds first", () => {
    const elevated = deriveMachineLoad({
      connected: true,
      activeThreads: 0,
      pressure: pressure({ cpu: "elevated" }),
      supportsHostPressure: true,
    });
    expect(elevated.tone).toBe("busy");
    expect(elevated.pressuredKinds).toEqual([{ kind: "cpu", level: "elevated" }]);

    const severe = deriveMachineLoad({
      connected: true,
      activeThreads: 1,
      pressure: pressure({ memory: "elevated", cpu: "severe", disk: "severe" }),
      supportsHostPressure: true,
    });
    expect(severe.tone).toBe("severe");
    expect(severe.pressuredKinds).toEqual([
      { kind: "disk", level: "severe" },
      { kind: "cpu", level: "severe" },
      { kind: "memory", level: "elevated" },
    ]);
    expect(
      formatMachineLoadSummary(
        deriveMachineLoad({
          connected: true,
          activeThreads: 2,
          pressure: undefined,
          supportsHostPressure: false,
        }),
      ),
    ).toBe("2 running");
    expect(formatMachineLoadSummary(severe)).toBe(
      "1 running · Disk almost full · CPU overloaded · Memory elevated",
    );
    expect(
      sameMachineLoad(severe, {
        ...severe,
        pressuredKinds: [
          { kind: "disk", level: "severe" },
          { kind: "cpu", level: "severe" },
          { kind: "memory", level: "elevated" },
        ],
      }),
    ).toBe(true);
    expect(sameMachineLoad(severe, elevated)).toBe(false);
  });
});

describe("createMachineLoadAtoms", () => {
  it("preserves object identity across unrelated updates and drops to offline on disconnect", () => {
    const envA = EnvironmentId.make("env-a");
    const phaseAtom = Atom.make<EnvironmentConnectionPhase>("connected");
    const threadsAtom = Atom.make<ReadonlyArray<OrchestrationV2ThreadShell>>([
      shell({ id: ThreadId.make("t-1"), status: "running" }),
    ]);
    const configAtom = Atom.make<MachineLoadServerConfig | null>({
      environment: {
        capabilities: { hostPressure: true },
      },
    });
    const atoms = createMachineLoadAtoms({
      connectionPhaseAtom: () => phaseAtom,
      environmentThreadsAtom: () => threadsAtom,
      serverConfigValueAtom: () => configAtom,
    });

    const registry = AtomRegistry.make();
    const first = registry.get(atoms.loadAtom(envA));
    expect(first).toEqual({
      tone: "active",
      activeThreads: 1,
      worstPressure: "none",
      pressuredKinds: [],
      pressureKnown: true,
    });

    // Unrelated thread mutation that keeps the active count at 1 keeps the exact MachineLoad reference.
    registry.set(threadsAtom, [
      shell({ id: ThreadId.make("t-1"), status: "running", itemCount: 99 }),
      shell({ id: ThreadId.make("t-2"), activeRunId: null, status: "completed" }),
    ]);
    expect(registry.get(atoms.loadAtom(envA))).toBe(first);

    // Disconnecting drops immediately to offline even if stale threads and pressure remain in state.
    registry.set(phaseAtom, "offline");
    expect(registry.get(atoms.loadAtom(envA)).tone).toBe("offline");
    expect(registry.get(atoms.loadAtom(envA)).activeThreads).toBe(0);
    expect(registry.get(atoms.loadAtom(null)).tone).toBe("offline");
  });
});
