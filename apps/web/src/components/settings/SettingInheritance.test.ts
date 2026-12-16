import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type FleetSettingsSnapshot,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { describe, expect, it } from "vite-plus/test";

import { filterFanoutPatchForFleet } from "../../mtalk/settings/fleetSettingsStore";
import { filterWebScopedFleetWrites } from "./useScopedSettings";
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

  it("shows the pull request templates value, not the writing mode, on the templates row", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        mode: "conventional_commits" as const,
        followChangeRequestTemplates: false,
      },
    };
    const layers = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId: null,
        ...resolveProjectSettings(settings, projectId),
      },
      settings,
      "sourceControlWritingStyle",
      undefined,
      "followChangeRequestTemplates",
    );
    expect(layers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual([
      ["environment", "Off", true],
      ["built-in", "On", false],
    ]);
    const modeOnly = {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...settings.sourceControlWritingStyle,
        followChangeRequestTemplates: true,
      },
    };
    expect(
      isEnvironmentSettingCustomized(
        modeOnly,
        "sourceControlWritingStyle",
        "followChangeRequestTemplates",
      ),
    ).toBe(false);
  });
  it("treats a project's pull request templates override as inherited on the writing row", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectId]: {
          sourceControlWritingStyle: {
            ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
            followChangeRequestTemplates: false,
          },
        },
      },
    };
    const layers = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId,
        ...resolveProjectSettings(settings, projectId),
      },
      settings,
      "sourceControlWritingStyle",
      undefined,
      ["mode", "customInstructions"],
    );
    expect(layers.map((layer) => [layer.key, layer.effective])).toEqual([
      ["project", false],
      ["environment", false],
      ["built-in", true],
    ]);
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
    const customCleanup = {
      mode: "custom" as const,
      rules: {
        worktreeKeepWhen: "uncommitted-changes" as const,
        worktreeAfterDays: 14,
        worktreeSettledAfterDays: null,
        worktreeOnMerge: false,
        worktreeOnDelete: false,
        worktreeUnchanged: false,
      },
    };
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      worktreeCleanup: customCleanup,
    };
    const cleanupEntry = {
      worktreeCleanup: customCleanup,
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

  it("keeps both raw keys of composite fleet entries on the first healthy Mac and skips paused targets when deduplicating", () => {
    const macPaused = EnvironmentId.make("mac-paused");
    const macHealthy1 = EnvironmentId.make("mac-healthy-1");
    const macHealthy2 = EnvironmentId.make("mac-healthy-2");
    const snapshots = new Map<EnvironmentId, FleetSettingsSnapshot>([
      [macPaused, makeFleetSnapshot({ pausedReason: "Paused: settings.json corrupt" })],
      [macHealthy1, makeFleetSnapshot()],
      [macHealthy2, makeFleetSnapshot()],
    ]);
    const compositePatch = {
      storageCleanup: DEFAULT_SERVER_SETTINGS.storageCleanup,
      worktreeCleanup: { mode: "off" as const },
    };

    const filtered = filterWebScopedFleetWrites(
      [
        { environmentId: macPaused, patch: compositePatch },
        { environmentId: macHealthy1, patch: compositePatch },
        { environmentId: macHealthy2, patch: compositePatch },
      ],
      (id) => snapshots.get(id) ?? null,
    );

    // Paused Mac does NOT claim the repo slot; first healthy Mac keeps BOTH raw cleanup keys; second healthy Mac deduplicates.
    expect(filtered).toEqual([
      { environmentId: macPaused, patch: compositePatch },
      { environmentId: macHealthy1, patch: compositePatch },
    ]);
  });
});
