import "~/index.css";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type FleetSettingsSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { FleetSettingsBannerContent } from "./FleetSettingsBanner";

const env1 = EnvironmentId.make("env-m1");

function makeSnapshot(patch: Partial<FleetSettingsSnapshot>): FleetSettingsSnapshot {
  return {
    fleetConnected: true,
    writable: true,
    devServerBlocked: false,
    pausedReason: null,
    configRepoFullName: "markwai/mtalk-config",
    lastSyncedAt: "2026-12-16T11:00:00.000Z",
    lastError: null,
    pendingPushCount: 0,
    overrideKeys: [],
    entries: {},
    joinConflicts: [],
    ...patch,
  };
}

describe("FleetSettingsBannerContent", () => {
  it("shows exact differing cleanup fields and requires confirmation before enabling Use fleet on destructive-only conflicts", async () => {
    const onResolveJoin = vi.fn().mockResolvedValue(null);
    const onJumpToSetting = vi.fn();

    await using screen = await render(
      <FleetSettingsBannerContent
        items={[
          {
            env: { environmentId: env1, label: "M1 MacBook Pro" },
            snapshot: makeSnapshot({
              joinConflicts: [
                {
                  entryKey: "cleanup",
                  destructive: true,
                  localValue: {
                    worktreeCleanup: null,
                    storageCleanup: {
                      ...DEFAULT_SERVER_SETTINGS.storageCleanup,
                      worktreeOnMerge: false,
                      worktreeAfterDays: null,
                    },
                  },
                  fleetValue: {
                    worktreeCleanup: null,
                    storageCleanup: {
                      ...DEFAULT_SERVER_SETTINGS.storageCleanup,
                      worktreeOnMerge: true,
                      worktreeAfterDays: 14,
                    },
                  },
                },
              ],
            }),
          },
        ]}
        writableIds={new Set([env1])}
        onJumpToSetting={onJumpToSetting}
        onResolveJoin={onResolveJoin}
        onResetOverride={vi.fn().mockResolvedValue(null)}
        onSetOverride={vi.fn().mockResolvedValue(null)}
        onSyncNow={vi.fn().mockResolvedValue(null)}
      />,
    );

    const mergeButton = screen.getByRole("button", { name: "Delete merged worktrees" });
    await expect.element(mergeButton).toBeVisible();
    await expect.element(screen.getByText("Delete inactive worktrees")).toBeVisible();
    await expect.element(screen.getByText("14 days")).toBeVisible();

    await mergeButton.click();
    expect(onJumpToSetting).toHaveBeenCalledWith(env1, {
      path: "/settings/worktrees",
      targetId: "storage-worktrees",
    });

    const useFleet = screen.getByRole("button", { name: "Use fleet" });
    await expect.element(useFleet).toBeDisabled();

    await screen.getByRole("checkbox").click();
    await expect.element(useFleet).toBeEnabled();

    await useFleet.click();
    expect(onResolveJoin).toHaveBeenCalledWith(env1, {
      choice: "use-fleet",
      includeDestructive: true,
    });
  });

  it("renders per-setting Use fleet / Keep local buttons when multiple settings conflict and collapses extra rows", async () => {
    const onResetOverride = vi.fn().mockResolvedValue(null);
    const onSetOverride = vi.fn().mockResolvedValue(null);

    await using screen = await render(
      <FleetSettingsBannerContent
        items={[
          {
            env: { environmentId: env1, label: "M1 MacBook Pro" },
            snapshot: makeSnapshot({
              joinConflicts: [
                {
                  entryKey: "fastWorktreeCheckout",
                  destructive: false,
                  localValue: true,
                  fleetValue: false,
                },
                {
                  entryKey: "branchNamingMode",
                  destructive: false,
                  localValue: "semantic",
                  fleetValue: "static",
                },
                {
                  entryKey: "defaultAutoPull",
                  destructive: false,
                  localValue: true,
                  fleetValue: false,
                },
                {
                  entryKey: "ghqCloneLayout",
                  destructive: false,
                  localValue: true,
                  fleetValue: false,
                },
              ],
            }),
          },
        ]}
        writableIds={new Set([env1])}
        onJumpToSetting={vi.fn()}
        onResolveJoin={vi.fn().mockResolvedValue(null)}
        onResetOverride={onResetOverride}
        onSetOverride={onSetOverride}
        onSyncNow={vi.fn().mockResolvedValue(null)}
      />,
    );

    await expect.element(screen.getByText("Fast worktree checkout")).toBeVisible();
    await expect.element(screen.getByText("Worktree branch naming")).toBeVisible();
    await expect.element(screen.getByText("Automatically pull")).toBeVisible();
    await expect.element(screen.getByText("Show 1 more change")).toBeVisible();

    await screen.getByRole("button", { name: "Show 1 more change" }).click();
    await expect.element(screen.getByText("Clone into host folders")).toBeVisible();
    await expect.element(screen.getByText("Show fewer")).toBeVisible();

    const useFleetButtons = screen.getByRole("button", { name: "Use fleet" });
    await useFleetButtons.nth(1).click();
    expect(onResetOverride).toHaveBeenCalledWith(env1, {
      entryKey: "fastWorktreeCheckout",
    });

    const keepLocalButtons = screen.getByRole("button", { name: "Keep local" });
    await keepLocalButtons.nth(1).click();
    expect(onSetOverride).toHaveBeenCalledWith(env1, {
      entryKey: "branchNamingMode",
      override: true,
    });
  });
});
