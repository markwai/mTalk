import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "../baseSchemas.ts";

/** Fork-only peer poke route telling online fleet Macs to pull fresh `fleet-settings.json`. */
export const MTALK_FLEET_SETTINGS_POKE_ROUTE = "/api/mtalk/fleet/settings/poke" as const;

export const MTALK_FLEET_SETTINGS_WS_METHODS = {
  mtalkFleetSettingsGet: "mtalk.fleetSettings.get",
  mtalkFleetSettingsSyncNow: "mtalk.fleetSettings.syncNow",
  mtalkFleetSettingsSetOverride: "mtalk.fleetSettings.setOverride",
  mtalkFleetSettingsReset: "mtalk.fleetSettings.reset",
  mtalkFleetSettingsResolveJoin: "mtalk.fleetSettings.resolveJoin",
} as const;

/**
 * Exact Phase 1 allow-list of logical `ServerSettings` entries synced via `fleet-settings.json`.
 * Coupled groups (`cleanup` = `worktreeCleanup` + `storageCleanup`, `idleCompaction` =
 * `compactIdleThreads` + `idleCompaction`) move as one atomic entry.
 */
export const FLEET_SERVER_SETTING_ENTRY_KEYS = [
  // General & Threads (24)
  "fastWorktreeCheckout",
  "responseStreamingMode",
  "enableProviderUpdateChecks",
  "continueThreadsAfterServerUpdate",
  "defaultAutoPull",
  "githubStarPromptDismissed",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleKeepPullRequests",
  "sidebarAutoSettleOnMerge",
  "idleCompaction",
  "snoozeLimitedThreads",
  "autoResumeLimitedThreads",
  "autoFallbackOverloadedThreads",
  "snoozePresets",
  "hiddenThreadTags",
  "hideTaggedThreads",
  "threadGroupsEnabled",
  "workflowSkippedRunsKept",
  "promptSuggestionsEnabled",
  "defaultThreadEnvMode",
  "newWorktreesStartFromOrigin",
  "worktreeSubmodules",
  "ghqCloneLayout",
  "disabledSkills",
  // Cleanup (1 atomic entry; destructive — never silently auto-adopted on join)
  "cleanup",
  // Git, Titles & Reviews (9)
  "threadTitleInstructions",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
  "removeAgentCreditsOnMerge",
  "sourceControlWritingStyle",
  "reviewGuidesEnabled",
  "reviewGuideInstructions",
  "pullRequestMergeMethod",
  // Speech Preferences (3)
  "speechModelId",
  "speechModelUnloadTimeout",
  "speechProjectCustomWords",
  // Usage Display & Pricing (4)
  "usageHistoryRetentionDays",
  "usagePriceOverrides",
  "usageAccountOrder",
  "usageModelAliases",
  // Provider-Scoped Model Selections (6)
  "defaultModelSelection",
  "fallbackModelSelection",
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "speechPostProcessingModelSelection",
] as const;

export const FleetServerSettingEntryKey = Schema.Literals(FLEET_SERVER_SETTING_ENTRY_KEYS);
export type FleetServerSettingEntryKey = typeof FleetServerSettingEntryKey.Type;

export const FleetSettingEntry = Schema.Struct({
  value: Schema.Unknown,
  updatedAt: IsoDateTime.check(
    Schema.makeFilter((value) => Number.isFinite(Date.parse(value)), { expected: "a finite date" }),
  ),
  /** Originating machine or device id (unbranded string so Phase 2 client devices fit). */
  by: TrimmedNonEmptyString,
  /** Optional driver/kind tag for provider-scoped model selections so custom ids never collide. */
  driver: Schema.optionalKey(TrimmedNonEmptyString),
});
export type FleetSettingEntry = typeof FleetSettingEntry.Type;

export const FleetSettingKeyStatus = Schema.Literals([
  "fleet",
  "local-override",
  "not-applicable",
  "pending-join",
]);
export type FleetSettingKeyStatus = typeof FleetSettingKeyStatus.Type;

export const FleetSettingKeyState = Schema.Struct({
  /** Widened to String on the wire so older clients never reject ServerConfig on future statuses. */
  status: Schema.String,
  fleetValue: Schema.optionalKey(Schema.Unknown),
  fleetUpdatedAt: Schema.optionalKey(IsoDateTime),
  fleetBy: Schema.optionalKey(Schema.String),
  localValue: Schema.optionalKey(Schema.Unknown),
  pendingSync: Schema.Boolean,
});
export type FleetSettingKeyState = typeof FleetSettingKeyState.Type;

export const FleetSettingsJoinConflict = Schema.Struct({
  /** Widened to String on the wire so older clients never reject ServerConfig on future keys. */
  entryKey: Schema.String,
  destructive: Schema.Boolean,
  localValue: Schema.Unknown,
  fleetValue: Schema.Unknown,
});
export type FleetSettingsJoinConflict = typeof FleetSettingsJoinConflict.Type;

export const FleetSettingsSnapshot = Schema.Struct({
  fleetConnected: Schema.Boolean,
  writable: Schema.Boolean,
  devServerBlocked: Schema.Boolean,
  pausedReason: Schema.NullOr(Schema.String),
  configRepoFullName: Schema.NullOr(Schema.String),
  lastSyncedAt: Schema.NullOr(IsoDateTime),
  lastError: Schema.NullOr(Schema.String),
  pendingPushCount: NonNegativeInt,
  overrideKeys: Schema.Array(Schema.String),
  entries: Schema.Record(Schema.String, FleetSettingKeyState),
  joinConflicts: Schema.Array(FleetSettingsJoinConflict),
});
export type FleetSettingsSnapshot = typeof FleetSettingsSnapshot.Type;

export const FleetSettingsSetOverrideInput = Schema.Struct({
  entryKey: FleetServerSettingEntryKey,
  override: Schema.Boolean,
});
export type FleetSettingsSetOverrideInput = typeof FleetSettingsSetOverrideInput.Type;

export const FleetSettingsResetInput = Schema.Struct({
  entryKey: Schema.optionalKey(FleetServerSettingEntryKey),
  /** Required when bulk-clearing overrides (`entryKey` omitted) to also adopt destructive `cleanup`. */
  includeDestructive: Schema.optionalKey(Schema.Boolean),
});
export type FleetSettingsResetInput = typeof FleetSettingsResetInput.Type;

export const FleetSettingsResolveJoinInput = Schema.Struct({
  choice: Schema.Literals(["use-fleet", "keep-local"]),
  /** Required to be true when adopting a destructive `cleanup` rule from Fleet on join. */
  includeDestructive: Schema.optionalKey(Schema.Boolean),
});
export type FleetSettingsResolveJoinInput = typeof FleetSettingsResolveJoinInput.Type;

export const FleetSettingsPokePayload = Schema.Struct({
  sha: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type FleetSettingsPokePayload = typeof FleetSettingsPokePayload.Type;

export class FleetSettingsError extends Schema.TaggedError<FleetSettingsError>()(
  "FleetSettingsError",
  {
    message: Schema.String,
  },
) {}
