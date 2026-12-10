import { EnvironmentId, type MtalkUpdateCheckResult } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  describeUpdateEverything,
  resolveRestoredRetry,
  resolveUpdateRunMachineStatus,
  type UpdateRunMachine,
} from "~/components/sidebar/updateEverything.logic";
import {
  collectMtalkAppUpdates,
  mtalkAppUpdateLanded,
  mtalkAppUpdateTimeout,
  type MtalkAppUpdateMachine,
} from "./updateEverything.logic";

const check: MtalkUpdateCheckResult = {
  current: {
    releaseTag: "old",
    commit: null,
    builtAt: null,
    releaseRepo: "markwai/mTalk",
    arch: "arm64",
    platform: "darwin",
    canSelfUpdate: true,
  },
  latestTag: "fleet-new",
  latestTitle: null,
  latestPublishedAt: null,
  latestNotes: null,
  releaseUrl: null,
  assetUrl: null,
  checksumsUrl: null,
  updateAvailable: true,
  checkedAt: "2026-12-10T00:00:00Z",
};

const machine = (
  name: string,
  overrides: Partial<MtalkAppUpdateMachine> = {},
): MtalkAppUpdateMachine => ({
  environmentId: EnvironmentId.make(name),
  label: name,
  connected: true,
  canApply: true,
  local: false,
  check,
  ...overrides,
});

describe("mTalk update everything", () => {
  it("collects connected eligible Macs and orders remote updates before the primary in both clients", () => {
    const { targets, skipped } = collectMtalkAppUpdates([
      machine("primary", { local: true }),
      machine("remote"),
      machine("offline", { connected: false }),
      machine("current", { check: { ...check, updateAvailable: false } }),
      machine("linux", { check: { ...check, current: { ...check.current, platform: "linux" } } }),
    ]);
    expect(targets.map(({ label, tag }) => [label, tag])).toEqual([
      ["remote", "fleet-new"],
      ["primary", "fleet-new"],
    ]);
    expect(skipped).toEqual([]);
  });

  it("lists manual and unauthorized hosts as skipped, including alongside their providers", () => {
    const plan = collectMtalkAppUpdates([
      machine("manual", {
        check: { ...check, current: { ...check.current, canSelfUpdate: false } },
      }),
      machine("denied", { canApply: false, check: null }),
      machine("disconnected-denied", { connected: false, canApply: false }),
    ]);
    expect(plan.targets).toEqual([]);
    expect(plan.skipped.map(({ label, reason }) => [label, reason])).toEqual([
      ["manual", "needs a manual update"],
      ["denied", "no permission"],
    ]);
    const view = describeUpdateEverything({
      localVersion: null,
      localMachines: [],
      servers: [],
      appUpdates: [],
      skipped: plan.skipped,
      providerMachines: [
        { environmentId: EnvironmentId.make("manual"), label: "manual", providers: ["Codex"] },
      ],
    });
    expect(view.rows.find(({ label }) => label === "manual")).toMatchObject({
      skipped: "needs a manual update",
      providers: ["Codex"],
    });
  });

  it("merges release tags and provider updates into one row per machine", () => {
    const { targets } = collectMtalkAppUpdates([
      machine("primary", { local: true }),
      machine("remote"),
    ]);
    const view = describeUpdateEverything({
      localVersion: null,
      localMachines: [],
      servers: [],
      appUpdates: targets,
      skipped: [],
      providerMachines: [
        { environmentId: EnvironmentId.make("remote"), label: "remote", providers: ["Claude"] },
      ],
    });
    expect(view.rows).toEqual([
      {
        environmentId: EnvironmentId.make("remote"),
        label: "remote",
        app: "desktop-app",
        appTag: "fleet-new",
        skipped: null,
        providers: ["Claude"],
      },
      {
        environmentId: EnvironmentId.make("primary"),
        label: "primary",
        app: "this-app",
        appTag: "fleet-new",
        skipped: null,
        providers: [],
      },
    ]);
  });

  it("requires reconnection and the exact target release before declaring an app landed", () => {
    expect(
      mtalkAppUpdateLanded("fleet-new", false, {
        ...check,
        current: { ...check.current, releaseTag: "fleet-new" },
      }),
    ).toBe(false);
    expect(mtalkAppUpdateLanded("fleet-new", true, check)).toBe(false);
    expect(mtalkAppUpdateLanded("fleet-new", true, null)).toBe(false);
    expect(
      mtalkAppUpdateLanded("fleet-new", true, {
        ...check,
        current: { ...check.current, releaseTag: "fleet-new" },
      }),
    ).toBe(true);
    expect(mtalkAppUpdateTimeout("fleet-new")).toBe("did not come back on fleet-new");
  });

  it("keeps app rows pending until settled and out of upstream server retries", () => {
    const row: UpdateRunMachine = {
      environmentId: EnvironmentId.make("remote"),
      label: "remote",
      updatesProviders: true,
      appTag: "fleet-new",
      appStarted: true,
      server: null,
      handedOffVersion: null,
      startedAt: 0,
      result: null,
      failure: null,
      providerFailure: null,
    };
    expect(resolveUpdateRunMachineStatus(row, "servers", { status: "idle" })).toBe("restarting");
    expect(
      resolveUpdateRunMachineStatus({ ...row, result: "failed" }, "servers", { status: "idle" }),
    ).toBe("failed");
    expect(resolveRestoredRetry({ ...row, result: "failed" }, [])).toBeNull();
  });
});
