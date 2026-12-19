import {
  containsSecretReference,
  DEFAULT_SERVER_SETTINGS,
  FLEET_SERVER_SETTING_ENTRY_KEYS,
  globalIdleCompaction,
  IdleCompactionMode,
  isManagedSettingPath,
  resolveProjectProviderInstanceEnabled,
  resolveTextGenerationSelectionEnabled,
  ServerSettings,
  StorageCleanupSettings,
  textGeneratorForSelection,
  ThreadEnvMode,
  WorktreeCleanup,
  type FleetServerSettingEntryKey,
  type FleetSettingEntry,
  type FleetSettingsJoinConflict,
  type ManagedPolicySummary,
  type ModelSelection,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const FLEET_SETTINGS_MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

export const FLEET_PROVIDER_SCOPED_ENTRY_KEYS: ReadonlySet<FleetServerSettingEntryKey> = new Set([
  "defaultModelSelection",
  "fallbackModelSelection",
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "speechPostProcessingModelSelection",
]);

/** Provider-scoped entries that can reference a `textGenerators` entry in addition to `providerInstances`. */
const TEXT_GENERATOR_ELIGIBLE_ENTRY_KEYS: ReadonlySet<FleetServerSettingEntryKey> = new Set([
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "speechPostProcessingModelSelection",
]);

export const FLEET_DESTRUCTIVE_ENTRY_KEYS: ReadonlySet<FleetServerSettingEntryKey> = new Set([
  "cleanup",
]);

export const FLEET_SYNCED_RAW_SERVER_SETTING_KEYS = [
  "worktreeCleanup",
  "storageCleanup",
  "fastWorktreeCheckout",
  "responseStreamingMode",
  "enableProviderUpdateChecks",
  "continueThreadsAfterServerUpdate",
  "speechModelId",
  "speechModelUnloadTimeout",
  "speechProjectCustomWords",
  "speechPostProcessingModelSelection",
  "defaultAutoPull",
  "defaultModelSelection",
  "fallbackModelSelection",
  "githubStarPromptDismissed",
  "sidebarAutoSettleAfterDays",
  "compactIdleThreads",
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
  "sidebarAutoSettleKeepPullRequests",
  "sidebarAutoSettleOnMerge",
  "defaultThreadEnvMode",
  "newWorktreesStartFromOrigin",
  "worktreeSubmodules",
  "ghqCloneLayout",
  "textGenerationModelSelection",
  "threadTitleInstructions",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
  "removeAgentCreditsOnMerge",
  "sourceControlWritingStyle",
  "sourceControlWriterModelSelection",
  "reviewGuidesEnabled",
  "reviewGuideModelSelection",
  "reviewGuideInstructions",
  "pullRequestMergeMethod",
  "usageHistoryRetentionDays",
  "usagePriceOverrides",
  "usageAccountOrder",
  "usageModelAliases",
  "disabledSkills",
] as const satisfies ReadonlyArray<keyof ServerSettings>;

export type FleetSyncedRawServerSettingKey = (typeof FLEET_SYNCED_RAW_SERVER_SETTING_KEYS)[number];

const ENTRY_KEY_SET: ReadonlySet<string> = new Set(FLEET_SERVER_SETTING_ENTRY_KEYS);

export function isFleetServerSettingEntryKey(value: string): value is FleetServerSettingEntryKey {
  return ENTRY_KEY_SET.has(value);
}

export function rawServerSettingKeyToFleetEntryKey(
  rawKey: string,
): FleetServerSettingEntryKey | null {
  if (rawKey === "worktreeCleanup" || rawKey === "storageCleanup") return "cleanup";
  if (rawKey === "compactIdleThreads" || rawKey === "idleCompaction") return "idleCompaction";
  return isFleetServerSettingEntryKey(rawKey) ? rawKey : null;
}

export function fleetEntryKeyToRawServerSettingKeys(
  entryKey: FleetServerSettingEntryKey,
): readonly (keyof ServerSettings)[] {
  if (entryKey === "cleanup") return ["worktreeCleanup", "storageCleanup"];
  if (entryKey === "idleCompaction") return ["compactIdleThreads", "idleCompaction"];
  return [entryKey];
}

export function isFleetSyncedRawServerSettingKey(
  rawKey: string,
): rawKey is FleetSyncedRawServerSettingKey {
  return rawServerSettingKeyToFleetEntryKey(rawKey) !== null;
}

const CleanupEntrySchema = Schema.Struct({
  worktreeCleanup: WorktreeCleanup,
  storageCleanup: StorageCleanupSettings,
});
type CleanupEntryValue = typeof CleanupEntrySchema.Type;

const CleanupEntryJsonCodec = Schema.toCodecJson(CleanupEntrySchema);
const IdleCompactionJsonCodec = Schema.toCodecJson(IdleCompactionMode);
const decodeCleanupSync = Schema.decodeUnknownSync(CleanupEntryJsonCodec);
const encodeCleanupSync = Schema.encodeSync(CleanupEntryJsonCodec);
const decodeIdleCompactionSync = Schema.decodeUnknownSync(IdleCompactionJsonCodec);

interface CompiledFieldCodec {
  readonly encodeSync: (value: unknown) => unknown;
  readonly decodeSync: (value: unknown) => unknown;
  readonly decodeOption: (value: unknown) => Option.Option<unknown>;
}

const COMPILED_FIELD_CODECS: Readonly<Record<FleetServerSettingEntryKey, CompiledFieldCodec>> =
  Object.fromEntries(
    FLEET_SERVER_SETTING_ENTRY_KEYS.map((entryKey) => {
      const codec = (
        entryKey === "cleanup"
          ? CleanupEntryJsonCodec
          : entryKey === "idleCompaction"
            ? IdleCompactionJsonCodec
            : entryKey === "defaultThreadEnvMode"
              ? Schema.toCodecJson(Schema.NullOr(ThreadEnvMode))
              : Schema.toCodecJson(ServerSettings.fields[entryKey])
      ) as Schema.Codec<unknown, unknown>;
      return [
        entryKey,
        {
          encodeSync: Schema.encodeSync(codec),
          decodeSync: Schema.decodeUnknownSync(codec),
          decodeOption: Schema.decodeUnknownOption(codec),
        },
      ];
    }),
  ) as Readonly<Record<FleetServerSettingEntryKey, CompiledFieldCodec>>;

export function sameFleetJsonValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (
    typeof left !== "object" ||
    typeof right !== "object" ||
    left === null ||
    right === null ||
    Array.isArray(left) !== Array.isArray(right)
  ) {
    return false;
  }
  if (Array.isArray(left)) {
    const rightArr = right as ReadonlyArray<unknown>;
    if (left.length !== rightArr.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (!sameFleetJsonValue(left[i], rightArr[i])) return false;
    }
    return true;
  }
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftObj).filter((key) => leftObj[key] !== undefined);
  const rightKeys = Object.keys(rightObj).filter((key) => rightObj[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(rightObj, key)) return false;
    if (!sameFleetJsonValue(leftObj[key], rightObj[key])) return false;
  }
  return true;
}

/** Extracts the canonical JSON-serializable value for a Fleet entry from `ServerSettings`. */
export function extractFleetEntryValue(
  entryKey: FleetServerSettingEntryKey,
  settings: ServerSettings,
): unknown {
  if (entryKey === "cleanup") {
    const value: CleanupEntryValue = {
      worktreeCleanup: settings.worktreeCleanup,
      storageCleanup: settings.storageCleanup,
    };
    return encodeCleanupSync(value);
  }
  if (entryKey === "idleCompaction") {
    return globalIdleCompaction(settings);
  }
  const raw = settings[entryKey];
  if (raw === undefined) return null;
  return COMPILED_FIELD_CODECS[entryKey].encodeSync(raw);
}

const DEFAULT_ENTRY_VALUES: Readonly<Record<FleetServerSettingEntryKey, unknown>> =
  Object.fromEntries(
    FLEET_SERVER_SETTING_ENTRY_KEYS.map((entryKey) => [
      entryKey,
      extractFleetEntryValue(entryKey, DEFAULT_SERVER_SETTINGS),
    ]),
  ) as Readonly<Record<FleetServerSettingEntryKey, unknown>>;

export function defaultFleetEntryValue(entryKey: FleetServerSettingEntryKey): unknown {
  return DEFAULT_ENTRY_VALUES[entryKey];
}

export function isDefaultFleetEntryValue(
  entryKey: FleetServerSettingEntryKey,
  value: unknown,
): boolean {
  return sameFleetJsonValue(value, defaultFleetEntryValue(entryKey));
}

/**
 * Decodes and validates a single entry value independently against its schema, rejecting any
 * payload containing secret references. Returns `Option.none()` when invalid or unsafe.
 */
export function decodeFleetEntryValue(
  entryKey: FleetServerSettingEntryKey,
  rawValue: unknown,
): Option.Option<unknown> {
  if (containsSecretReference(rawValue)) return Option.none();
  const codec = COMPILED_FIELD_CODECS[entryKey];
  const decoded = codec.decodeOption(rawValue);
  if (Option.isNone(decoded)) return Option.none();
  if (containsSecretReference(decoded.value)) return Option.none();
  return Option.some(codec.encodeSync(decoded.value));
}

/** Infers the driver/kind for a provider-scoped model selection on the originating Mac. */
export function resolveSelectionDriver(
  entryKey: FleetServerSettingEntryKey,
  value: unknown,
  settings: Pick<ServerSettings, "providerInstances" | "textGenerators">,
): string | undefined {
  if (!FLEET_PROVIDER_SCOPED_ENTRY_KEYS.has(entryKey)) return undefined;
  if (!value || typeof value !== "object" || !("instanceId" in value)) return undefined;
  const instanceId = (value as ModelSelection).instanceId;
  if (TEXT_GENERATOR_ELIGIBLE_ENTRY_KEYS.has(entryKey)) {
    const tg = textGeneratorForSelection(settings, instanceId);
    if (tg) return `textGenerator:${tg.kind}`;
  }
  const instance = Object.hasOwn(settings.providerInstances, instanceId)
    ? settings.providerInstances[instanceId]
    : undefined;
  return instance?.driver ?? instanceId;
}

/**
 * Checks whether a provider-scoped model selection from Fleet can run on `settings`:
 * target must have that `instanceId` enabled in `providerInstances` (or `textGenerators` for
 * text-generation keys) with a matching driver if `driver` metadata is present.
 */
export function isProviderScopedEntryCompatible(
  entryKey: FleetServerSettingEntryKey,
  value: unknown,
  settings: Pick<
    ServerSettings,
    "providerInstances" | "projectSettingsOverrides" | "textGenerators"
  >,
  expectedDriver?: string,
): boolean {
  if (!FLEET_PROVIDER_SCOPED_ENTRY_KEYS.has(entryKey)) return true;
  if (value === null || value === undefined) return true;
  if (typeof value !== "object" || !("instanceId" in value)) return false;
  const selection = value as ModelSelection;
  const instanceId = selection.instanceId;
  const enabled = TEXT_GENERATOR_ELIGIBLE_ENTRY_KEYS.has(entryKey)
    ? resolveTextGenerationSelectionEnabled(settings, null, instanceId)
    : resolveProjectProviderInstanceEnabled(settings, null, instanceId);
  if (!enabled) return false;
  if (expectedDriver !== undefined) {
    const localDriver = resolveSelectionDriver(entryKey, value, settings);
    if (localDriver !== expectedDriver) return false;
  }
  return true;
}

/** True when a `cleanup` entry enables any automatic deletion rule. */
export function isCleanupEntryDestructive(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<CleanupEntryValue>;
  if (entry.worktreeCleanup && entry.worktreeCleanup.mode === "custom") {
    const r = entry.worktreeCleanup.rules;
    if (
      r.worktreeAfterDays !== null ||
      r.worktreeSettledAfterDays !== null ||
      r.worktreeOnMerge ||
      r.worktreeOnDelete ||
      r.worktreeUnchanged
    ) {
      return true;
    }
  }
  const s = entry.storageCleanup;
  if (s) {
    if (
      s.worktreeAfterDays !== null ||
      s.worktreeSettledAfterDays !== null ||
      s.worktreeOnMerge ||
      s.worktreeOnDelete ||
      s.worktreeUnchanged ||
      s.browserArtifactsAfterDays !== null ||
      s.logsAfterDays !== null
    ) {
      return true;
    }
  }
  return false;
}

export function isFleetEntryManagedLocked(
  entryKey: FleetServerSettingEntryKey,
  policy: ManagedPolicySummary | undefined,
): boolean {
  if (!policy) return false;
  const rawKeys = fleetEntryKeyToRawServerSettingKeys(entryKey);
  if (rawKeys.some((key) => isManagedSettingPath(policy, key))) return true;
  if (entryKey === "cleanup") {
    return policy.lockedSettings.some(
      (path) => path.startsWith("storageCleanup.") || path.startsWith("worktreeCleanup."),
    );
  }
  if (entryKey === "sourceControlWritingStyle") {
    return policy.lockedSettings.some((path) => path.startsWith("sourceControlWritingStyle."));
  }
  return false;
}

/**
 * Builds a complete-replacement `ServerSettingsPatch` for a single decoded Fleet entry,
 * including `null` deletions for removed entries in map-valued keys (`usagePriceOverrides`,
 * `usageModelAliases`) and full field replacement for nested structs.
 */
export function buildPatchForFleetEntry(
  entryKey: FleetServerSettingEntryKey,
  decodedValue: unknown,
  currentSettings: ServerSettings,
): ServerSettingsPatch {
  if (entryKey === "cleanup") {
    const decoded = decodeCleanupSync(decodedValue);
    return {
      worktreeCleanup: decoded.worktreeCleanup,
      storageCleanup: {
        worktreeKeepWhen: decoded.storageCleanup.worktreeKeepWhen,
        worktreeAfterDays: decoded.storageCleanup.worktreeAfterDays,
        worktreeSettledAfterDays: decoded.storageCleanup.worktreeSettledAfterDays,
        worktreeOnMerge: decoded.storageCleanup.worktreeOnMerge,
        worktreeOnDelete: decoded.storageCleanup.worktreeOnDelete,
        worktreeUnchanged: decoded.storageCleanup.worktreeUnchanged,
        browserArtifactsAfterDays: decoded.storageCleanup.browserArtifactsAfterDays,
        logsAfterDays: decoded.storageCleanup.logsAfterDays,
      },
    };
  }
  if (entryKey === "idleCompaction") {
    const mode = decodeIdleCompactionSync(decodedValue);
    return {
      idleCompaction: mode,
      compactIdleThreads: mode === "beforeCacheExpires",
    };
  }
  if (entryKey === "usagePriceOverrides") {
    const incoming = COMPILED_FIELD_CODECS.usagePriceOverrides.decodeSync(
      decodedValue,
    ) as ServerSettings["usagePriceOverrides"];
    const patchMap: Record<string, ServerSettings["usagePriceOverrides"][string] | null> = {};
    for (const key of Object.keys(currentSettings.usagePriceOverrides)) {
      if (!Object.hasOwn(incoming, key)) patchMap[key] = null;
    }
    for (const [key, val] of Object.entries(incoming)) {
      patchMap[key] = val;
    }
    return { usagePriceOverrides: patchMap };
  }
  if (entryKey === "usageModelAliases") {
    const incoming = COMPILED_FIELD_CODECS.usageModelAliases.decodeSync(
      decodedValue,
    ) as ServerSettings["usageModelAliases"];
    const patchMap: Record<string, string | null> = {};
    for (const key of Object.keys(currentSettings.usageModelAliases)) {
      if (!Object.hasOwn(incoming, key)) patchMap[key] = null;
    }
    for (const [key, val] of Object.entries(incoming)) {
      patchMap[key] = val;
    }
    return { usageModelAliases: patchMap };
  }
  if (entryKey === "sourceControlWritingStyle") {
    const incoming = COMPILED_FIELD_CODECS.sourceControlWritingStyle.decodeSync(
      decodedValue,
    ) as ServerSettings["sourceControlWritingStyle"];
    return {
      sourceControlWritingStyle: {
        mode: incoming.mode,
        customInstructions: incoming.customInstructions,
        followChangeRequestTemplates: incoming.followChangeRequestTemplates,
      },
    };
  }
  const decoded = COMPILED_FIELD_CODECS[entryKey].decodeSync(decodedValue);
  return { [entryKey]: decoded } as ServerSettingsPatch;
}

/**
 * Stamps a revision timestamp ONCE at the local write boundary.
 * Ensures monotonicity against `lastSeenMs` while clamping future clock skew from remote peers
 * to `nowMs + FLEET_SETTINGS_MAX_CLOCK_SKEW_MS` on the writer side only.
 */
export function mintFleetRevisionTimestamp(nowMs: number, lastSeenMs = 0): string {
  const clampedSeen = Math.min(lastSeenMs, nowMs + FLEET_SETTINGS_MAX_CLOCK_SKEW_MS);
  const nextMs = Math.max(nowMs, clampedSeen + 1);
  return DateTime.formatIso(DateTime.makeUnsafe(nextMs));
}

/** Deterministic LWW comparator: newer `updatedAt` wins; tie-break lexicographically by `by`. */
export function compareFleetEntries(left: FleetSettingEntry, right: FleetSettingEntry): number {
  const leftMs = Date.parse(left.updatedAt);
  const rightMs = Date.parse(right.updatedAt);
  if (leftMs !== rightMs) return leftMs > rightMs ? 1 : -1;
  if (left.by !== right.by) return left.by > right.by ? 1 : -1;
  return 0;
}

export function mergeFleetServerMaps(
  remote: Readonly<Record<string, FleetSettingEntry>>,
  pending: Readonly<Record<string, FleetSettingEntry>>,
): {
  readonly merged: Record<string, FleetSettingEntry>;
  readonly changed: boolean;
} {
  const merged: Record<string, FleetSettingEntry> = { ...remote };
  let changed = false;
  for (const [key, localEntry] of Object.entries(pending)) {
    const remoteEntry = merged[key];
    if (!remoteEntry || compareFleetEntries(localEntry, remoteEntry) > 0) {
      merged[key] = localEntry;
      changed = true;
    }
  }
  return { merged, changed };
}

/** Computes which logical Fleet entries were touched and changed between `previous` and `next`. */
export function detectChangedFleetEntries(
  patch: ServerSettingsPatch,
  previous: ServerSettings,
  next: ServerSettings,
): ReadonlyArray<FleetServerSettingEntryKey> {
  const touched = new Set<FleetServerSettingEntryKey>();
  for (const rawKey of Object.keys(patch)) {
    const entryKey = rawServerSettingKeyToFleetEntryKey(rawKey);
    if (entryKey !== null) touched.add(entryKey);
  }
  const changed: FleetServerSettingEntryKey[] = [];
  for (const entryKey of touched) {
    const prevVal = extractFleetEntryValue(entryKey, previous);
    const nextVal = extractFleetEntryValue(entryKey, next);
    if (!sameFleetJsonValue(prevVal, nextVal)) {
      changed.push(entryKey);
    }
  }
  return changed;
}

export interface FirstJoinPlan {
  /** Entries to adopt from remote immediately (local is at default, non-destructive). */
  readonly adoptFromRemote: ReadonlyArray<{
    readonly entryKey: FleetServerSettingEntryKey;
    readonly entry: FleetSettingEntry;
    readonly decodedValue: unknown;
  }>;
  /** Entries customized locally that are absent from remote -> seed into remote. */
  readonly seedToRemote: Readonly<Record<string, FleetSettingEntry>>;
  /** Conflicts requiring the user's one-time join choice (D3). */
  readonly conflicts: ReadonlyArray<FleetSettingsJoinConflict>;
}

/**
 * Plans first-join reconciliation: adopts non-destructive Fleet entries when local is at default,
 * flags local customizations and destructive `cleanup` rules for D3 user choice, and seeds local
 * customizations absent from Fleet.
 */
export function computeFirstJoinPlan(input: {
  readonly remoteExists: boolean;
  readonly remoteServerEntries: Readonly<Record<string, FleetSettingEntry>>;
  readonly localRawDiskKeys: ReadonlySet<string>;
  readonly localSettings: ServerSettings;
  readonly existingOverrides: ReadonlySet<FleetServerSettingEntryKey>;
  /** Values last applied from a fleet; unchanged disk entries matching these are not local edits. */
  readonly appliedFromFleetValues?: Readonly<Record<string, unknown>>;
  readonly managedPolicy?: ManagedPolicySummary;
  readonly nowMs: number;
  readonly by: string;
}): FirstJoinPlan {
  const adoptFromRemote: Array<{
    readonly entryKey: FleetServerSettingEntryKey;
    readonly entry: FleetSettingEntry;
    readonly decodedValue: unknown;
  }> = [];
  const seedToRemote: Record<string, FleetSettingEntry> = {};
  const conflicts: FleetSettingsJoinConflict[] = [];

  let lastSeenMs = 0;
  for (const entry of Object.values(input.remoteServerEntries)) {
    const ts = Date.parse(entry.updatedAt);
    if (Number.isFinite(ts) && ts > lastSeenMs) lastSeenMs = ts;
  }

  for (const entryKey of FLEET_SERVER_SETTING_ENTRY_KEYS) {
    if (isFleetEntryManagedLocked(entryKey, input.managedPolicy)) continue;
    if (input.existingOverrides.has(entryKey)) continue;

    const rawKeys = fleetEntryKeyToRawServerSettingKeys(entryKey);
    const localValue = extractFleetEntryValue(entryKey, input.localSettings);
    const matchesPriorFleetValue =
      input.appliedFromFleetValues !== undefined &&
      Object.hasOwn(input.appliedFromFleetValues, entryKey) &&
      sameFleetJsonValue(localValue, input.appliedFromFleetValues[entryKey]);
    const localCustomized =
      !matchesPriorFleetValue &&
      rawKeys.some((k) => input.localRawDiskKeys.has(k)) &&
      !isDefaultFleetEntryValue(entryKey, localValue);

    const remoteEntry = input.remoteServerEntries[entryKey];

    if (!input.remoteExists || !remoteEntry) {
      if (localCustomized) {
        const decodedLocal = decodeFleetEntryValue(entryKey, localValue);
        if (Option.isNone(decodedLocal)) continue;
        const driver = resolveSelectionDriver(entryKey, decodedLocal.value, input.localSettings);
        const updatedAt = mintFleetRevisionTimestamp(input.nowMs, lastSeenMs);
        lastSeenMs = Date.parse(updatedAt);
        seedToRemote[entryKey] = {
          value: decodedLocal.value,
          updatedAt,
          by: input.by,
          ...(driver !== undefined ? { driver } : {}),
        };
      }
      continue;
    }

    const decoded = decodeFleetEntryValue(entryKey, remoteEntry.value);
    if (Option.isNone(decoded)) continue;
    if (
      !isProviderScopedEntryCompatible(
        entryKey,
        decoded.value,
        input.localSettings,
        remoteEntry.driver,
      )
    ) {
      continue;
    }

    if (sameFleetJsonValue(localValue, decoded.value)) {
      continue;
    }

    const destructive =
      FLEET_DESTRUCTIVE_ENTRY_KEYS.has(entryKey) && isCleanupEntryDestructive(decoded.value);

    if (localCustomized || destructive) {
      conflicts.push({
        entryKey,
        destructive,
        localValue,
        fleetValue: decoded.value,
      });
    } else {
      adoptFromRemote.push({
        entryKey,
        entry: remoteEntry,
        decodedValue: decoded.value,
      });
    }
  }

  return { adoptFromRemote, seedToRemote, conflicts };
}
