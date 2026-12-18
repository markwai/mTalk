import "~/index.css";
import { EnvironmentId, type FleetSettingsSnapshot } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { FleetSettingOverridePill } from "./FleetSettingOverridePill";

const mocks = vi.hoisted(() => ({
  resetFleetSettingOverride: vi.fn(),
  setFleetSettingOverride: vi.fn(),
}));

vi.mock("./fleetSettingsStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./fleetSettingsStore")>();
  return {
    ...actual,
    resetFleetSettingOverride: mocks.resetFleetSettingOverride,
    setFleetSettingOverride: mocks.setFleetSettingOverride,
  };
});

function makeSnapshot(
  entries: FleetSettingsSnapshot["entries"],
  overrideKeys: FleetSettingsSnapshot["overrideKeys"] = [],
): FleetSettingsSnapshot {
  return {
    fleetConnected: true,
    writable: true,
    devServerBlocked: false,
    pausedReason: null,
    configRepoFullName: "markwai/mtalk-config",
    lastSyncedAt: "2026-12-11T12:00:00.000Z",
    lastError: null,
    pendingPushCount: 0,
    overrideKeys,
    entries,
    joinConflicts: [],
  };
}

describe("FleetSettingOverridePill", () => {
  const envId = EnvironmentId.make("env-mac-1");

  it("renders Local only × pill for overridden keys and resets on click", async () => {
    mocks.resetFleetSettingOverride.mockReset();
    mocks.resetFleetSettingOverride.mockResolvedValue(
      makeSnapshot({ branchNamePrefix: { status: "fleet", pendingSync: false } }),
    );

    await using screen = await render(
      <FleetSettingOverridePill
        environmentId={envId}
        snapshot={makeSnapshot(
          { branchNamePrefix: { status: "local-override", pendingSync: false } },
          ["branchNamePrefix"],
        )}
        settingKeys={["branchNamePrefix"]}
        serverScoped
        canWrite
      />,
    );

    const pill = screen.getByRole("button", { name: /Local only/i });
    await expect.element(pill).toBeVisible();
    await pill.click();
    expect(mocks.resetFleetSettingOverride).toHaveBeenCalledWith(envId, {
      entryKey: "branchNamePrefix",
    });
  });

  it("renders This Mac only for strictly local server settings and Not available on this Mac for incompatible F* keys", async () => {
    await using localScreen = await render(
      <FleetSettingOverridePill
        environmentId={envId}
        snapshot={makeSnapshot({})}
        settingKeys={["worktreesDirectory"]}
        serverScoped
        canWrite
      />,
    );
    await expect.element(localScreen.getByText("This Mac only")).toBeVisible();

    await using incompatScreen = await render(
      <FleetSettingOverridePill
        environmentId={envId}
        snapshot={makeSnapshot({
          defaultModelSelection: { status: "not-applicable", pendingSync: false },
        })}
        settingKeys={["defaultModelSelection"]}
        serverScoped
        canWrite
      />,
    );
    await expect.element(incompatScreen.getByText("Not available on this Mac")).toBeVisible();
  });

  it("shows a visible Fleet indicator for synced settings in both single-Mac and multi-Mac views", async () => {
    mocks.setFleetSettingOverride.mockReset();
    mocks.setFleetSettingOverride.mockResolvedValue(
      makeSnapshot({ fastWorktreeCheckout: { status: "local-override", pendingSync: false } }),
    );

    await using singleScreen = await render(
      <FleetSettingOverridePill
        environmentId={envId}
        snapshot={makeSnapshot({ fastWorktreeCheckout: { status: "fleet", pendingSync: false } })}
        settingKeys={["fastWorktreeCheckout"]}
        serverScoped
        canWrite
      />,
    );

    const fleetBtn = singleScreen.getByRole("button", { name: /Fleet/i });
    await expect.element(fleetBtn).toBeVisible();
    await fleetBtn.click();
    expect(mocks.setFleetSettingOverride).toHaveBeenCalledWith(envId, {
      entryKey: "fastWorktreeCheckout",
      override: true,
    });

    await using multiScreen = await render(
      <FleetSettingOverridePill
        environmentId={null}
        snapshot={null}
        multiEnvironments={[
          {
            environmentId: envId,
            label: "M1 Mac",
            snapshot: makeSnapshot({
              fastWorktreeCheckout: { status: "fleet", pendingSync: false },
            }),
          },
          {
            environmentId: EnvironmentId.make("env-mac-2"),
            label: "M2 Mac",
            snapshot: makeSnapshot({
              fastWorktreeCheckout: { status: "fleet", pendingSync: false },
            }),
          },
        ]}
        settingKeys={["fastWorktreeCheckout"]}
        serverScoped
        canWrite
      />,
    );

    await expect.element(multiScreen.getByText("Fleet")).toBeVisible();
  });
});
