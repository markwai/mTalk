import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type FleetSettingsSnapshot,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { describe, expect, it } from "vite-plus/test";

import { filterFanoutPatchForFleet } from "../../mtalk/settings/fleetSettingsStore";
import { isEnvironmentSettingCustomized, settingInheritanceLayers } from "./SettingInheritance";

const environmentId = EnvironmentId.make("laptop");
const projectId = ProjectId.make("project");

describe("settingInheritanceLayers", () => {
  it("labels idle compaction modes and resolves the default layer", () => {
    const cases = [
      [
        { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "onReturn" as const },
        [
          ["environment", "Inherits", false],
          ["built-in", "When you return", true],
        ],
      ],
      [
        { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "beforeCacheExpires" as const },
        [
          ["environment", "Before the cache expires (beta)", true],
          ["built-in", "When you return", false],
        ],
      ],
      [
        { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "off" as const },
        [
          ["environment", "Never", true],
          ["built-in", "When you return", false],
        ],
      ],
      [
        { ...DEFAULT_SERVER_SETTINGS, compactIdleThreads: true },
        [
          ["environment", "Before the cache expires (beta)", true],
          ["built-in", "When you return", false],
        ],
      ],
    ] as const;

    for (const [settings, expected] of cases) {
      const layers = settingInheritanceLayers(
        {
          environmentId,
          label: "Laptop",
          projectId: null,
          ...resolveProjectSettings(settings, projectId),
        },
        settings,
        "idleCompaction",
      );
      expect(layers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual(expected);
      expect(isEnvironmentSettingCustomized(settings, "idleCompaction")).toBe(expected[0][2]);
      expect(isEnvironmentSettingCustomized(settings, "compactIdleThreads")).toBe(expected[0][2]);
    }
  });
});

describe("settingInheritanceLayers agent feedback", () => {
  it("labels agent feedback modes as the Labs picker does", () => {
    const settings = { ...DEFAULT_SERVER_SETTINGS, agentFeedback: { mode: "on-request" as const } };
    const layers = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId: null,
        ...resolveProjectSettings(settings, projectId),
      },
      settings,
      "agentFeedback",
    );
    expect(layers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual([
      ["environment", "When I ask", true],
      ["built-in", "Off", false],
    ]);
  });
});

function makeFleetSnapshot(patch: Partial<FleetSettingsSnapshot> = {}): FleetSettingsSnapshot {
  return {
    fleetConnected: true,
    writable: true,
    devServerBlocked: false,
    pausedReason: null,
    configRepoFullName: "markwai/mtalk-config",
    lastSyncedAt: "2026-12-11T10:00:00.000Z",
    lastError: null,
    pendingPushCount: 0,
    overrideKeys: [],
    entries: {},
    joinConflicts: [],
    ...patch,
  };
}

describe("settingInheritanceLayers fleet layer", () => {
  it("unwraps composite cleanup values and respects pendingSync / not-applicable / pending-join states", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      worktreeCleanup: { mode: "afterDays" as const, days: 14 },
    };
    const cleanupEntry = {
      worktreeCleanup: { mode: "afterDays" as const, days: 14 },
      storageCleanup: DEFAULT_SERVER_SETTINGS.storageCleanup,
    };

    const syncedLayers = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId: null,
        ...resolveProjectSettings(settings, projectId),
      },
      settings,
      "worktreeCleanup",
      undefined,
      makeFleetSnapshot({
        entries: {
          cleanup: { status: "fleet", fleetValue: cleanupEntry, pendingSync: false },
        },
      }),
    );
    expect(syncedLayers.find((l) => l.key === "fleet")).toMatchObject({
      effective: true,
      value: "Custom",
    });

    const pendingLayers = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId: null,
        ...resolveProjectSettings(settings, projectId),
      },
      settings,
      "worktreeCleanup",
      undefined,
      makeFleetSnapshot({
        entries: {
          cleanup: { status: "fleet", fleetValue: cleanupEntry, pendingSync: true },
        },
      }),
    );
    expect(pendingLayers.find((l) => l.key === "fleet")?.effective).toBe(false);
    expect(pendingLayers.find((l) => l.key === "environment")?.effective).toBe(true);

    const notApplicableLayers = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId: null,
        ...resolveProjectSettings(settings, projectId),
      },
      settings,
      "worktreeCleanup",
      undefined,
      makeFleetSnapshot({
        entries: {
          cleanup: { status: "not-applicable", fleetValue: cleanupEntry, pendingSync: false },
        },
      }),
    );
    expect(notApplicableLayers.find((l) => l.key === "fleet")?.effective).toBe(false);
  });
});

describe("filterFanoutPatchForFleet", () => {
  const macA = EnvironmentId.make("mac-a");
  const macB = EnvironmentId.make("mac-b");
  const legacyMac = EnvironmentId.make("legacy");

  it("drops Fleet-synced keys between fleet-capable Macs (including cold snapshots) and protects source overrides", () => {
    // Two fleet-capable Macs with cold (undefined) snapshots fail closed for fleet keys, keeping local-only keys.
    const coldResult = filterFanoutPatchForFleet({
      sourceId: macA,
      targetId: macB,
      sourceConfig: { mtalkFleetSettings: true },
      targetConfig: { mtalkFleetSettings: true },
      patch: { branchNamePrefix: "mw", keepAwakeWhileAgentsWork: true },
    });
    expect(coldResult).toEqual({ keepAwakeWhileAgentsWork: true });

    // Source Mac has a local override -> never fan it out even to a legacy Mac without fleet settings.
    const overrideResult = filterFanoutPatchForFleet({
      sourceId: macA,
      targetId: legacyMac,
      sourceConfig: {
        mtalkFleetSettings: true,
        mtalkFleetSettingsSnapshot: makeFleetSnapshot({ overrideKeys: ["branchNamePrefix"] }),
      },
      targetConfig: { mtalkFleetSettings: false },
      patch: { branchNamePrefix: "laptop-only", defaultAutoPull: false },
    });
    expect(overrideResult).toEqual({ defaultAutoPull: false });
  });
});
