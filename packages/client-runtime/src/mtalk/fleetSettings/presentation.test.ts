import { DEFAULT_SERVER_SETTINGS, FLEET_SERVER_SETTING_ENTRY_KEYS } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  describeFleetJoinConflict,
  fleetSettingLabel,
  fleetSettingWebTarget,
  formatFleetSettingValue,
} from "./presentation.ts";

describe("fleet settings presentation", () => {
  it("provides a non-empty human-readable label and web target for every synced entry key", () => {
    for (const key of FLEET_SERVER_SETTING_ENTRY_KEYS) {
      const label = fleetSettingLabel(key);
      expect(label.length).toBeGreaterThan(0);
      expect(label).not.toBe(key);
      expect(fleetSettingWebTarget(key)?.path).toMatch(/^\/settings\//);
    }
    expect(fleetSettingLabel("someFutureSettingKey")).toBe("Some future setting key");
  });

  it("expands composite cleanup conflicts to only the specific differing rules", () => {
    const view = describeFleetJoinConflict({
      entryKey: "cleanup",
      destructive: true,
      localValue: {
        worktreeCleanup: null,
        storageCleanup: {
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: false,
          worktreeAfterDays: null,
          logsAfterDays: 30,
        },
      },
      fleetValue: {
        worktreeCleanup: null,
        storageCleanup: {
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: true,
          worktreeAfterDays: 14,
          logsAfterDays: 30,
        },
      },
    });

    expect(view.lines.map((line) => [line.label, line.localDisplay, line.fleetDisplay])).toEqual([
      ["Delete merged worktrees", "Off", "On"],
      ["Delete inactive worktrees", "Off", "14 days"],
    ]);
    expect(view.lines[0]?.web).toEqual({
      path: "/settings/worktrees",
      targetId: "storage-worktrees",
    });
  });

  it("expands sourceControlWritingStyle conflicts to only differing fields", () => {
    const view = describeFleetJoinConflict({
      entryKey: "sourceControlWritingStyle",
      destructive: false,
      localValue: {
        mode: "repo_conventions",
        customInstructions: "",
        followChangeRequestTemplates: true,
      },
      fleetValue: {
        mode: "conventional_commits",
        customInstructions: "",
        followChangeRequestTemplates: false,
      },
    });

    expect(view.lines.map((line) => [line.label, line.localDisplay, line.fleetDisplay])).toEqual([
      ["Commit and pull request writing", "Repository conventions", "Conventional Commits"],
      ["Follow pull request templates", "On", "Off"],
    ]);
  });

  it("disambiguates model selections that share the same model name", () => {
    const sameModelDiffOptions = describeFleetJoinConflict({
      entryKey: "defaultModelSelection",
      destructive: false,
      localValue: {
        instanceId: "codex",
        model: "gpt-6.3-astra",
        options: { reasoningEffort: "high" },
      },
      fleetValue: {
        instanceId: "codex",
        model: "gpt-6.3-astra",
        options: { reasoningEffort: "xhigh" },
      },
    });

    expect(sameModelDiffOptions.lines[0]?.localDisplay).toBe(
      "gpt-6.3-astra (reasoningEffort=high)",
    );
    expect(sameModelDiffOptions.lines[0]?.fleetDisplay).toBe(
      "gpt-6.3-astra (reasoningEffort=xhigh)",
    );

    const sameModelDiffInstance = describeFleetJoinConflict({
      entryKey: "defaultModelSelection",
      destructive: false,
      localValue: { instanceId: "codex-work", model: "gpt-6.3-astra" },
      fleetValue: { instanceId: "codex-personal", model: "gpt-6.3-astra" },
    });

    expect(sameModelDiffInstance.lines[0]?.localDisplay).toBe("codex-work / gpt-6.3-astra");
    expect(sameModelDiffInstance.lines[0]?.fleetDisplay).toBe("codex-personal / gpt-6.3-astra");
  });

  it("formats enums, snooze presets, nulls, and prefers fresher liveFleetValue", () => {
    expect(formatFleetSettingValue("sidebarAutoSettleAfterDays", null)).toBe("Never");
    expect(formatFleetSettingValue("sidebarAutoSettleAfterDays", 7)).toBe("7 days");
    expect(formatFleetSettingValue("speechModelUnloadTimeout", "min_10")).toBe("10 min");
    expect(
      formatFleetSettingValue("snoozePresets", [
        { kind: "after", minutes: 60 },
        { kind: "at", day: "tomorrow", time: "09:00" },
      ]),
    ).toBe("1h, Tomorrow 09:00");

    const view = describeFleetJoinConflict(
      {
        entryKey: "fastWorktreeCheckout",
        destructive: false,
        localValue: true,
        fleetValue: false,
      },
      { liveFleetValue: false },
    );
    expect(view.lines).toEqual([
      {
        id: "fastWorktreeCheckout",
        label: "Fast worktree checkout",
        localDisplay: "On",
        fleetDisplay: "Off",
        web: { path: "/settings/labs", targetId: "worktree-fast-checkout" },
      },
    ]);
  });
});
