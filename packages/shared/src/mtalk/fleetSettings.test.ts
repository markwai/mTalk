import {
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  FLEET_SERVER_SETTING_ENTRY_KEYS,
  ProviderDriverKind,
  ProviderInstanceId,
  requiredScopesForServerSettingsPatch,
  ServerSettingsPatch,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  buildPatchForFleetEntry,
  compareFleetEntries,
  computeFirstJoinPlan,
  decodeFleetEntryValue,
  defaultFleetEntryValue,
  detectChangedFleetEntries,
  extractFleetEntryValue,
  FLEET_SETTINGS_MAX_CLOCK_SKEW_MS,
  FLEET_SYNCED_RAW_SERVER_SETTING_KEYS,
  isProviderScopedEntryCompatible,
  mergeFleetServerMaps,
  mintFleetRevisionTimestamp,
  rawServerSettingKeyToFleetEntryKey,
  resolveSelectionDriver,
} from "./fleetSettings.ts";

describe("fleetSettings contract & shared engine", () => {
  it("every allow-listed entry builds a valid ServerSettingsPatch requiring strictly settings:write", () => {
    expect(FLEET_SERVER_SETTING_ENTRY_KEYS).toHaveLength(46);
    expect(FLEET_SYNCED_RAW_SERVER_SETTING_KEYS).toHaveLength(48);

    const decodePatch = Schema.decodeUnknownSync(ServerSettingsPatch);
    for (const entryKey of FLEET_SERVER_SETTING_ENTRY_KEYS) {
      const def = defaultFleetEntryValue(entryKey);
      const decoded = decodeFleetEntryValue(entryKey, def);
      expect(Option.isSome(decoded)).toBe(true);
      const patch = buildPatchForFleetEntry(
        entryKey,
        Option.getOrThrow(decoded),
        DEFAULT_SERVER_SETTINGS,
      );
      expect(Object.keys(patch).length).toBeGreaterThan(0);
      expect(() => decodePatch(patch)).not.toThrow();
      expect(requiredScopesForServerSettingsPatch(patch)).toEqual([AuthSettingsWriteScope]);
    }
  });

  it("rejects secret references and never includes sensitive/local-only keys", () => {
    const forbidden = [
      "cloudSpeechCredentials",
      "providerInstances",
      "sourceControlHosts",
      "usageLimitSources",
      "textGenerators",
      "secretProviders",
      "mcpServers",
      "defaultRuntimeMode",
      "requireConnectDeviceApproval",
      "enablePreviewTunnel",
      "enableAgentBrowserAccess",
      "defaultProjectScripts",
      "worktreesDirectory",
      "addProjectBaseDirectory",
      "environmentName",
      "environmentIcon",
      "projectSettingsOverrides",
      "favorites",
      "providerModelPreferences",
      "usageModelFilter",
    ];
    for (const key of forbidden) {
      expect(rawServerSettingKeyToFleetEntryKey(key)).toBeNull();
    }

    const secretPayload = {
      $secret: { providerId: "1password", key: "api-key" },
    };
    expect(Option.isNone(decodeFleetEntryValue("branchNamePrefix", secretPayload))).toBe(true);
    expect(
      Option.isNone(
        decodeFleetEntryValue("usageModelAliases", {
          foo: secretPayload,
        }),
      ),
    ).toBe(true);
  });

  it("builds complete-replacement patches with null tombstones for map-valued keys", () => {
    const current: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      usageModelAliases: { oldAlias: "claude-sonnet", keptAlias: "gpt-6" },
      usagePriceOverrides: {
        oldModel: { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 },
        keptModel: { inputCostPerMillionTokens: 3, outputCostPerMillionTokens: 4 },
      },
    };
    const aliasPatch = buildPatchForFleetEntry(
      "usageModelAliases",
      { keptAlias: "gpt-6.1" },
      current,
    );
    expect(aliasPatch.usageModelAliases).toEqual({
      oldAlias: null,
      keptAlias: "gpt-6.1",
    });

    const pricePatch = buildPatchForFleetEntry(
      "usagePriceOverrides",
      { keptModel: { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 6 } },
      current,
    );
    expect(pricePatch.usagePriceOverrides).toEqual({
      oldModel: null,
      keptModel: { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 6 },
    });
  });

  it("couples cleanup and idleCompaction into atomic entries", () => {
    const next: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      idleCompaction: "beforeCacheExpires",
      compactIdleThreads: true,
    };
    expect(extractFleetEntryValue("idleCompaction", next)).toBe("beforeCacheExpires");
    const patch = buildPatchForFleetEntry("idleCompaction", "off", next);
    expect(patch).toEqual({ idleCompaction: "off", compactIdleThreads: false });

    const changed = detectChangedFleetEntries(
      { idleCompaction: "beforeCacheExpires" },
      DEFAULT_SERVER_SETTINGS,
      next,
    );
    expect(changed).toEqual(["idleCompaction"]);
  });

  it("checks providerInstances and textGenerators compatibility plus driver match for F* keys", () => {
    const customId = ProviderInstanceId.make("work-codex");
    const tgId = ProviderInstanceId.make("openrouter-fast");
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [customId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      textGenerators: {
        [tgId]: {
          kind: "openaiCompatible",
          baseUrl: "https://example.com/v1",
          apiKey: "",
          enabled: true,
        },
      },
    };
    const selection = { instanceId: customId, model: "gpt-6-luna", options: [] };
    expect(resolveSelectionDriver("defaultModelSelection", selection, settings)).toBe("codex");
    expect(
      isProviderScopedEntryCompatible("defaultModelSelection", selection, settings, "codex"),
    ).toBe(true);
    expect(
      isProviderScopedEntryCompatible("defaultModelSelection", selection, settings, "claudeAgent"),
    ).toBe(false);

    const tgSelection = { instanceId: tgId, model: "fast-1", options: [] };
    expect(resolveSelectionDriver("textGenerationModelSelection", tgSelection, settings)).toBe(
      "textGenerator:openaiCompatible",
    );
    expect(
      isProviderScopedEntryCompatible(
        "textGenerationModelSelection",
        tgSelection,
        settings,
        "textGenerator:openaiCompatible",
      ),
    ).toBe(true);
    // Non-text-gen key cannot use a textGenerator id
    expect(isProviderScopedEntryCompatible("defaultModelSelection", tgSelection, settings)).toBe(
      false,
    );
    // Clearing to null is always compatible
    expect(isProviderScopedEntryCompatible("defaultModelSelection", null, settings)).toBe(true);
  });

  it("stamps monotonic writer-clamped timestamps and merges deterministically", () => {
    const now = Date.parse("2026-12-11T12:00:00.000Z");
    const wayInFuture = now + 60 * 60 * 1000;
    const minted = mintFleetRevisionTimestamp(now, wayInFuture);
    expect(Date.parse(minted)).toBe(now + FLEET_SETTINGS_MAX_CLOCK_SKEW_MS + 1);

    const a = { value: "a", updatedAt: "2026-12-11T12:00:00.000Z", by: "env-a" };
    const b = { value: "b", updatedAt: "2026-12-11T12:00:00.000Z", by: "env-b" };
    expect(compareFleetEntries(b, a)).toBeGreaterThan(0);

    const { merged, changed } = mergeFleetServerMaps(
      { branchNamePrefix: b },
      { branchNamePrefix: a, ghqCloneLayout: { value: true, updatedAt: a.updatedAt, by: "env-a" } },
    );
    expect(changed).toBe(true);
    expect(merged.branchNamePrefix?.value).toBe("b");
    expect(merged.ghqCloneLayout?.value).toBe(true);
  });

  it("computes first-join plan: adopts defaults, flags local diffs & destructive cleanup, seeds missing", () => {
    const nowMs = Date.parse("2026-12-11T12:00:00.000Z");
    const localSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      branchNamePrefix: "local-prefix",
      ghqCloneLayout: true,
    };
    const plan = computeFirstJoinPlan({
      remoteExists: true,
      remoteServerEntries: {
        branchNamePrefix: {
          value: "fleet-prefix",
          updatedAt: "2026-12-11T11:00:00.000Z",
          by: "mac-a",
        },
        defaultAutoPull: { value: true, updatedAt: "2026-12-11T11:00:00.000Z", by: "mac-a" },
        cleanup: {
          value: {
            worktreeCleanup: { mode: "off" },
            storageCleanup: {
              ...DEFAULT_SERVER_SETTINGS.storageCleanup,
              worktreeOnMerge: true,
            },
          },
          updatedAt: "2026-12-11T11:00:00.000Z",
          by: "mac-a",
        },
      },
      localRawDiskKeys: new Set(["branchNamePrefix", "ghqCloneLayout"]),
      localSettings,
      existingOverrides: new Set(),
      nowMs,
      by: "mac-b",
    });

    expect(plan.adoptFromRemote.map((item) => item.entryKey)).toEqual(["defaultAutoPull"]);
    expect(Object.keys(plan.seedToRemote)).toEqual(["ghqCloneLayout"]);
    expect(plan.conflicts.map((c) => ({ key: c.entryKey, destructive: c.destructive }))).toEqual([
      { key: "cleanup", destructive: true },
      { key: "branchNamePrefix", destructive: false },
    ]);
  });
});
