import {
  FLEET_SERVER_SETTING_ENTRY_KEYS,
  IdleCompactionMode,
  type FleetServerSettingEntryKey,
  type FleetSettingsJoinConflict,
  type ModelSelection,
  type SnoozePresetSetting,
  type StorageCleanupSettings,
  type WorktreeCleanup,
  type WorktreeCleanupRules,
  type WorktreeKeepWhen,
  type WorktreeSubmodules,
} from "@t3tools/contracts";
import {
  isFleetServerSettingEntryKey,
  sameFleetJsonValue,
} from "@t3tools/shared/mtalk/fleetSettings";
import { mSource, msg, part, plural, type M, type Msg } from "gt-i18n";
import { idleCompactionModeLabel } from "../../contractLabels.ts";

export interface FleetSettingWebTarget {
  readonly path: string;
  readonly targetId?: string;
}

export interface FleetSettingPresentationMeta {
  readonly label: string | Msg;
  readonly web?: FleetSettingWebTarget;
}

export interface FleetSettingDiffLine {
  readonly id: string;
  readonly label: string;
  readonly localDisplay: string;
  readonly fleetDisplay: string;
  readonly web?: FleetSettingWebTarget;
}

export interface FleetJoinConflictView {
  readonly entryKey: string;
  readonly title: string;
  readonly destructive: boolean;
  readonly web?: FleetSettingWebTarget;
  readonly lines: ReadonlyArray<FleetSettingDiffLine>;
}

const MAX_INLINE_TEXT_LENGTH = 48;
const MAX_INLINE_LIST_ITEMS = 3;

const FLEET_SETTING_META: Readonly<
  Record<FleetServerSettingEntryKey, FleetSettingPresentationMeta>
> = {
  fastWorktreeCheckout: {
    label: msg("Fast worktree checkout"),
    web: { path: "/settings/labs", targetId: "worktree-fast-checkout" },
  },
  responseStreamingMode: {
    label: msg("Response streaming"),
    web: { path: "/settings/threads", targetId: "response-streaming" },
  },
  enableProviderUpdateChecks: {
    label: msg("Provider update checks"),
    web: { path: "/settings/maintenance", targetId: "provider-update-checks" },
  },
  continueThreadsAfterServerUpdate: {
    label: msg("Continue threads after restarts"),
    web: { path: "/settings/maintenance", targetId: "continue-threads-after-server-update" },
  },
  defaultAutoPull: {
    label: msg("Automatically pull"),
    web: { path: "/settings/source-control", targetId: "automatic-pull" },
  },
  githubStarPromptDismissed: {
    label: msg("GitHub star prompt"),
    web: { path: "/settings/about" },
  },
  sidebarAutoSettleAfterDays: {
    label: msg("Auto-settle inactive threads"),
    web: { path: "/settings/threads", targetId: "auto-settle-inactive-threads" },
  },
  sidebarAutoSettleKeepPullRequests: {
    label: msg("Keep threads with a PR"),
    web: { path: "/settings/threads", targetId: "keep-threads-with-pull-requests" },
  },
  sidebarAutoSettleOnMerge: {
    label: msg("Auto-settle merged threads"),
    web: { path: "/settings/threads", targetId: "auto-settle-merged-threads" },
  },
  idleCompaction: {
    label: msg("Compact idle threads"),
    web: { path: "/settings/providers", targetId: "compact-idle-threads" },
  },
  snoozeLimitedThreads: {
    label: msg("Snooze until limits reset"),
    web: { path: "/settings/threads", targetId: "snooze-limited-threads" },
  },
  autoResumeLimitedThreads: {
    label: msg("Resume after usage limits"),
    web: { path: "/settings/threads", targetId: "auto-resume-limited-threads" },
  },
  autoFallbackOverloadedThreads: {
    label: msg("Auto-switch model on overload or usage limits"),
    web: { path: "/settings/threads", targetId: "auto-fallback-overloaded-threads" },
  },
  snoozePresets: {
    label: msg("Snooze options"),
    web: { path: "/settings/threads", targetId: "snooze-options" },
  },
  hiddenThreadTags: {
    label: msg("Hidden thread tags"),
    web: { path: "/settings/threads" },
  },
  hideTaggedThreads: {
    label: msg("Hide tagged threads"),
    web: { path: "/settings/threads" },
  },
  threadGroupsEnabled: {
    label: msg("Thread groups"),
    web: { path: "/settings/threads" },
  },
  workflowSkippedRunsKept: {
    label: msg("Skipped workflow runs kept"),
    web: { path: "/settings/labs", targetId: "workflow-skipped-runs" },
  },
  promptSuggestionsEnabled: {
    label: msg("Suggest next prompt"),
    web: { path: "/settings/threads", targetId: "prompt-suggestions" },
  },
  defaultThreadEnvMode: {
    label: msg("New threads"),
    web: { path: "/settings/threads", targetId: "new-threads" },
  },
  newWorktreesStartFromOrigin: {
    label: msg("Start worktrees from remote"),
    web: { path: "/settings/worktrees", targetId: "start-from-origin" },
  },
  worktreeSubmodules: {
    label: msg("Worktree submodules"),
    web: { path: "/settings/worktrees", targetId: "worktree-submodules" },
  },
  ghqCloneLayout: {
    label: msg("Clone into host folders"),
    web: { path: "/settings/threads", targetId: "ghq-clone-layout" },
  },
  disabledSkills: {
    label: msg("Disabled skills"),
    web: { path: "/settings/tools" },
  },
  cleanup: {
    label: msg("Automatic cleanup rules"),
    web: { path: "/settings/worktrees", targetId: "storage-worktrees" },
  },
  threadTitleInstructions: {
    label: msg("Thread title instructions"),
    web: { path: "/settings/threads", targetId: "thread-title-instructions" },
  },
  branchNamingMode: {
    label: msg("Worktree branch naming"),
    web: { path: "/settings/worktrees", targetId: "worktree-branch-naming" },
  },
  branchNamePrefix: {
    label: msg("Branch name prefix"),
    web: { path: "/settings/worktrees", targetId: "worktree-branch-naming" },
  },
  branchNameInstructions: {
    label: msg("Branch name instructions"),
    web: { path: "/settings/worktrees", targetId: "worktree-branch-naming" },
  },
  removeAgentCreditsOnMerge: {
    label: msg("Remove agent credits when merging"),
    web: { path: "/settings/source-control", targetId: "remove-agent-credits-on-merge" },
  },
  sourceControlWritingStyle: {
    label: msg("Commit and pull request writing"),
    web: { path: "/settings/source-control", targetId: "source-control-writing-style" },
  },
  reviewGuidesEnabled: {
    label: msg("Review guides"),
    web: { path: "/settings/source-control", targetId: "review-guides" },
  },
  reviewGuideInstructions: {
    label: msg("Review guide instructions"),
    web: { path: "/settings/source-control", targetId: "review-guide-instructions" },
  },
  pullRequestMergeMethod: {
    label: msg("Default merge method"),
    web: { path: "/settings/source-control", targetId: "pull-request-merge-method" },
  },
  speechModelId: {
    label: msg("Transcription model"),
    web: { path: "/settings/voice", targetId: "speech-models" },
  },
  speechModelUnloadTimeout: {
    label: msg("Transcription model unload timeout"),
    web: { path: "/settings/voice", targetId: "speech-hardware" },
  },
  speechProjectCustomWords: {
    label: msg("Voice dictionary"),
    web: { path: "/settings/voice", targetId: "speech-dictionary" },
  },
  usageHistoryRetentionDays: {
    label: msg("Usage history retention"),
    web: { path: "/settings/providers", targetId: "usage-providers" },
  },
  usagePriceOverrides: {
    label: msg("Usage price overrides"),
    web: { path: "/settings/providers", targetId: "usage-providers" },
  },
  usageAccountOrder: {
    label: msg("Usage account order"),
    web: { path: "/settings/providers", targetId: "usage-providers" },
  },
  usageModelAliases: {
    label: msg("Usage model aliases"),
    web: { path: "/settings/providers", targetId: "usage-providers" },
  },
  defaultModelSelection: {
    label: msg("Default model"),
    web: { path: "/settings/threads", targetId: "default-model" },
  },
  fallbackModelSelection: {
    label: msg("Fallback model"),
    web: { path: "/settings/threads", targetId: "fallback-model" },
  },
  textGenerationModelSelection: {
    label: msg("Text generation model"),
    web: { path: "/settings/threads", targetId: "text-generation-model" },
  },
  sourceControlWriterModelSelection: {
    label: msg("Source control writer model"),
    web: { path: "/settings/source-control", targetId: "source-control-writer-model" },
  },
  reviewGuideModelSelection: {
    label: msg("Review guide model"),
    web: { path: "/settings/source-control", targetId: "review-guide-model" },
  },
  speechPostProcessingModelSelection: {
    label: msg("Voice cleanup model"),
    web: { path: "/settings/voice", targetId: "speech-post-processing-model" },
  },
};

const WORKTREE_SUBMODULES_LABELS: Readonly<Record<WorktreeSubmodules, string | Msg>> = {
  recursive: msg("All submodules"),
  "top-level": msg("Top-level only"),
  none: msg("Skip submodules"),
};

const WORKTREE_KEEP_WHEN_LABELS: Readonly<Record<WorktreeKeepWhen, string | Msg>> = {
  "any-local-files": msg("Any local files"),
  "uncommitted-changes": msg("Uncommitted changes"),
  "tracked-changes": msg("Edited tracked files"),
};

const PULL_REQUEST_MERGE_METHOD_LABELS: Readonly<Record<string, string | Msg>> = {
  merge: msg("Merge commit"),
  squash: msg("Squash and merge"),
  rebase: msg("Rebase and merge"),
  "fast-forward": msg("Fast-forward"),
};

const WRITING_STYLE_MODE_LABELS: Readonly<Record<string, string | Msg>> = {
  repo_conventions: msg("Repository conventions"),
  conventional_commits: msg("Conventional Commits"),
  custom: msg("Custom instructions"),
};

const BRANCH_NAMING_MODE_LABELS: Readonly<Record<string, string | Msg>> = {
  static: msg("Static"),
  semantic: msg("Semantic"),
  custom: msg("Custom"),
};

const RESPONSE_STREAMING_LABELS: Readonly<Record<string, string | Msg>> = {
  turn: msg("After each turn"),
  paragraph: msg("By paragraph"),
};

const SPEECH_UNLOAD_LABELS: Readonly<Record<string, string | Msg>> = {
  never: msg({ context: "unload timeout" })`Never`,
  immediately: msg("Immediately"),
  min_2: msg("2 min"),
  min_5: msg("5 min"),
  min_10: msg("10 min"),
  min_15: msg("15 min"),
  hour_1: msg("1 hour"),
};

const SNOOZE_DAY_LABELS: Readonly<Record<string, string | Msg>> = {
  today: msg("Today"),
  tomorrow: msg("Tomorrow"),
  monday: msg("Mon"),
  tuesday: msg("Tue"),
  wednesday: msg("Wed"),
  thursday: msg("Thu"),
  friday: msg("Fri"),
  saturday: msg("Sat"),
  sunday: msg("Sun"),
};

function humanizeUnknownKey(key: string): string {
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim();
  if (spaced.length === 0) return key;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

export function fleetSettingLabel(entryKey: string, resolve: M = mSource): string {
  if (isFleetServerSettingEntryKey(entryKey)) {
    return resolve(FLEET_SETTING_META[entryKey].label);
  }
  return humanizeUnknownKey(entryKey);
}

export function fleetSettingWebTarget(entryKey: string): FleetSettingWebTarget | undefined {
  if (isFleetServerSettingEntryKey(entryKey)) {
    return FLEET_SETTING_META[entryKey].web;
  }
  return undefined;
}

export function allFleetSettingEntryKeys(): ReadonlyArray<FleetServerSettingEntryKey> {
  return FLEET_SERVER_SETTING_ENTRY_KEYS;
}

function formatDays(days: number, resolve: M): string {
  return resolve(
    msg`${plural(
      { count: days },
      {
        one: part`${{ count: days }} day`,
        other: part`${{ count: days }} days`,
      },
    )}`,
  );
}

function formatRetentionDays(
  days: number | null | undefined,
  allowZeroImmediate: boolean,
  resolve: M,
): string {
  if (days === null || days === undefined) {
    return resolve(msg({ context: "setting value" })`Off`);
  }
  if (allowZeroImmediate && days === 0) {
    return resolve(msg("At next cleanup"));
  }
  return formatDays(days, resolve);
}

function formatBool(value: boolean, resolve: M): string {
  return value
    ? resolve(msg({ context: "setting value" })`On`)
    : resolve(msg({ context: "setting value" })`Off`);
}

function formatTextPreview(value: string, resolve: M): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return resolve(msg({ context: "empty setting value" })`None`);
  if (normalized.length <= MAX_INLINE_TEXT_LENGTH) return normalized;
  return `${normalized.slice(0, MAX_INLINE_TEXT_LENGTH - 1)}…`;
}

function formatSnoozePreset(preset: unknown, resolve: M): string | null {
  if (!preset || typeof preset !== "object") return null;
  const candidate = preset as Partial<SnoozePresetSetting>;
  if (candidate.kind === "after" && typeof candidate.minutes === "number") {
    if (candidate.minutes % 60 === 0 && candidate.minutes >= 60) {
      return `${candidate.minutes / 60}h`;
    }
    return `${candidate.minutes}m`;
  }
  if (
    candidate.kind === "at" &&
    typeof candidate.day === "string" &&
    typeof candidate.time === "string"
  ) {
    const dayLabel = SNOOZE_DAY_LABELS[candidate.day];
    return `${dayLabel ? resolve(dayLabel) : candidate.day} ${candidate.time}`;
  }
  return null;
}

function formatListPreview(items: ReadonlyArray<string>, resolve: M): string {
  if (items.length === 0) return resolve(msg({ context: "empty setting value" })`None`);
  if (items.length <= MAX_INLINE_LIST_ITEMS) return items.join(", ");
  const remaining = items.length - MAX_INLINE_LIST_ITEMS;
  const head = items.slice(0, MAX_INLINE_LIST_ITEMS).join(", ");
  return resolve(msg`${{ head }} +${{ count: remaining }} more`);
}

function isModelSelectionValue(value: unknown): value is ModelSelection {
  return (
    typeof value === "object" &&
    value !== null &&
    "model" in value &&
    typeof (value as { model: unknown }).model === "string" &&
    "instanceId" in value &&
    typeof (value as { instanceId: unknown }).instanceId === "string"
  );
}

function formatModelSelection(
  value: ModelSelection,
  options?: { readonly includeInstance?: boolean; readonly includeOptions?: boolean },
): string {
  const base = options?.includeInstance ? `${value.instanceId} / ${value.model}` : value.model;
  if (options?.includeOptions && value.options && Object.keys(value.options).length > 0) {
    const optionSummary = Object.entries(value.options)
      .filter(([, val]) => val !== undefined && val !== null)
      .map(([key, val]) => `${key}=${String(val)}`)
      .join(", ");
    if (optionSummary.length > 0) return `${base} (${optionSummary})`;
  }
  return base;
}

function formatRecordPreview(
  record: Readonly<Record<string, unknown>>,
  otherRecord: Readonly<Record<string, unknown>> | null,
  resolve: M,
): string {
  const keys = Object.keys(record);
  if (keys.length === 0) return resolve(msg({ context: "empty setting value" })`None`);

  // Prioritize keys that differ from the other side so truncated previews surface the actual diff.
  const ordered = otherRecord
    ? [
        ...keys.filter((key) => !sameFleetJsonValue(record[key], otherRecord[key])),
        ...keys.filter((key) => sameFleetJsonValue(record[key], otherRecord[key])),
      ]
    : keys;

  const formatted = ordered.map((key) => {
    const val = record[key];
    if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
      return `${key}: ${String(val)}`;
    }
    if (val && typeof val === "object") {
      const compact = Object.entries(val as Record<string, unknown>)
        .filter(([, fieldVal]) => fieldVal !== undefined && fieldVal !== null)
        .slice(0, 2)
        .map(([fieldKey, fieldVal]) => `${fieldKey}=${String(fieldVal)}`)
        .join(", ");
      return compact ? `${key} (${compact})` : key;
    }
    return key;
  });
  return formatListPreview(formatted, resolve);
}

export function formatFleetSettingValue(
  entryKey: string,
  value: unknown,
  resolve: M = mSource,
  peerValue?: unknown,
): string {
  if (value === null || value === undefined) {
    switch (entryKey) {
      case "pullRequestMergeMethod":
        return resolve(msg("Last selected"));
      case "sidebarAutoSettleAfterDays":
        return resolve(msg({ context: "setting value" })`Never`);
      case "defaultModelSelection":
        return resolve(msg("Automatic"));
      case "fallbackModelSelection":
        return resolve(msg({ context: "empty setting value" })`None`);
      case "textGenerationModelSelection":
        return resolve(msg("Automatic"));
      case "sourceControlWriterModelSelection":
      case "speechPostProcessingModelSelection":
        return resolve(msg("Text generation model"));
      case "reviewGuideModelSelection":
        return resolve(msg("Source control writer model"));
      case "defaultThreadEnvMode":
        return resolve(msg("Local"));
      case "worktreeSubmodules":
        return resolve(msg("Inherit"));
      default:
        return resolve(msg("Not set"));
    }
  }

  if (typeof value === "boolean") {
    if (entryKey === "githubStarPromptDismissed") {
      return value ? resolve(msg("Dismissed")) : resolve(msg("Shown"));
    }
    return formatBool(value, resolve);
  }

  if (typeof value === "number") {
    if (entryKey === "sidebarAutoSettleAfterDays" || entryKey === "usageHistoryRetentionDays") {
      return formatDays(value, resolve);
    }
    if (entryKey === "workflowSkippedRunsKept") {
      return resolve(
        msg`${plural(
          { count: value },
          {
            one: part`${{ count: value }} run`,
            other: part`${{ count: value }} runs`,
          },
        )}`,
      );
    }
    return String(value);
  }

  if (typeof value === "string") {
    if (entryKey === "responseStreamingMode" && value in RESPONSE_STREAMING_LABELS) {
      return resolve(RESPONSE_STREAMING_LABELS[value]!);
    }
    if (entryKey === "idleCompaction") {
      const mode = IdleCompactionMode.literals.find((candidate) => candidate === value);
      if (mode) return idleCompactionModeLabel(mode, resolve);
    }
    if (entryKey === "defaultThreadEnvMode") {
      if (value === "local") return resolve(msg("Local"));
      if (value === "worktree") return resolve(msg("Worktree"));
    }
    if (entryKey === "worktreeSubmodules" && value in WORKTREE_SUBMODULES_LABELS) {
      return resolve(WORKTREE_SUBMODULES_LABELS[value as WorktreeSubmodules]);
    }
    if (entryKey === "branchNamingMode" && value in BRANCH_NAMING_MODE_LABELS) {
      return resolve(BRANCH_NAMING_MODE_LABELS[value]!);
    }
    if (entryKey === "pullRequestMergeMethod" && value in PULL_REQUEST_MERGE_METHOD_LABELS) {
      return resolve(PULL_REQUEST_MERGE_METHOD_LABELS[value]!);
    }
    if (entryKey === "speechModelUnloadTimeout" && value in SPEECH_UNLOAD_LABELS) {
      return resolve(SPEECH_UNLOAD_LABELS[value]!);
    }
    return formatTextPreview(value, resolve);
  }

  if (Array.isArray(value)) {
    if (entryKey === "snoozePresets") {
      const labels = value
        .map((item) => formatSnoozePreset(item, resolve))
        .filter((item): item is string => item !== null);
      return formatListPreview(labels, resolve);
    }
    const items = value
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          const rec = item as Record<string, unknown>;
          if (typeof rec.provider === "string" && typeof rec.value === "string") {
            return `${rec.provider}: ${rec.value}`;
          }
          if (typeof rec.name === "string") return rec.name;
          if (typeof rec.id === "string") return rec.id;
          if (typeof rec.skill === "string") return rec.skill;
          if (typeof rec.label === "string") return rec.label;
        }
        return null;
      })
      .filter((item): item is string => item !== null && item.length > 0);
    if (items.length === value.length) {
      return formatListPreview(items, resolve);
    }
    return resolve(
      msg`${plural(
        { count: value.length },
        {
          one: part`${{ count: value.length }} item`,
          other: part`${{ count: value.length }} items`,
        },
      )}`,
    );
  }

  if (typeof value === "object") {
    if (isModelSelectionValue(value)) {
      const peerSelection = isModelSelectionValue(peerValue) ? peerValue : null;
      const sameModel = peerSelection !== null && peerSelection.model === value.model;
      const includeInstance =
        sameModel && peerSelection !== null && peerSelection.instanceId !== value.instanceId;
      const includeOptions =
        sameModel &&
        !includeInstance &&
        peerSelection !== null &&
        !sameFleetJsonValue(value.options ?? {}, peerSelection.options ?? {});
      return formatModelSelection(value, { includeInstance, includeOptions });
    }

    if (entryKey === "sourceControlWritingStyle") {
      const style = value as {
        readonly mode?: string;
        readonly followChangeRequestTemplates?: boolean;
        readonly customInstructions?: string;
      };
      const modeLabel =
        style.mode && style.mode in WRITING_STYLE_MODE_LABELS
          ? resolve(WRITING_STYLE_MODE_LABELS[style.mode]!)
          : (style.mode ?? resolve(msg({ context: "setting value" })`Custom`));
      return modeLabel;
    }

    if (entryKey === "cleanup") {
      return summarizeCleanupValue(value, resolve);
    }

    const record = value as Record<string, unknown>;
    const peerRecord =
      peerValue && typeof peerValue === "object" && !Array.isArray(peerValue)
        ? (peerValue as Record<string, unknown>)
        : null;
    return formatRecordPreview(record, peerRecord, resolve);
  }

  return String(value);
}

interface CleanupComposite {
  readonly worktreeCleanup?: WorktreeCleanup;
  readonly storageCleanup?: Partial<StorageCleanupSettings>;
}

function parseCleanupComposite(value: unknown): CleanupComposite {
  if (!value || typeof value !== "object") return {};
  return value as CleanupComposite;
}

function formatWorktreeCleanupMode(value: WorktreeCleanup | undefined, resolve: M): string {
  if (value === null || value === undefined) return resolve(msg("Use storage rules"));
  if (value.mode === "off") return resolve(msg({ context: "setting value" })`Off`);
  return resolve(msg({ context: "setting value" })`Custom`);
}

function summarizeCleanupValue(value: unknown, resolve: M): string {
  const parsed = parseCleanupComposite(value);
  const rules: Partial<StorageCleanupSettings> = {
    ...parsed.storageCleanup,
    ...(parsed.worktreeCleanup?.mode === "custom" ? parsed.worktreeCleanup.rules : {}),
  };
  const active: string[] = [];
  if (parsed.worktreeCleanup?.mode === "off") {
    active.push(resolve(msg("Worktree cleanup off")));
  } else {
    if (rules.worktreeOnDelete) active.push(resolve(msg("Deleted threads")));
    if (rules.worktreeOnMerge) active.push(resolve(msg("Merged PRs")));
    if (typeof rules.worktreeAfterDays === "number") {
      active.push(
        resolve(msg`Inactive >${{ days: formatDays(rules.worktreeAfterDays, resolve) }}`),
      );
    }
    if (typeof rules.worktreeSettledAfterDays === "number") {
      active.push(
        resolve(
          msg`Settled >${{ days: formatRetentionDays(rules.worktreeSettledAfterDays, true, resolve) }}`,
        ),
      );
    }
    if (rules.worktreeUnchanged) active.push(resolve(msg("Unchanged worktrees")));
  }
  if (typeof rules.browserArtifactsAfterDays === "number") {
    active.push(
      resolve(msg`Captures >${{ days: formatDays(rules.browserArtifactsAfterDays, resolve) }}`),
    );
  }
  if (typeof rules.logsAfterDays === "number") {
    active.push(resolve(msg`Logs >${{ days: formatDays(rules.logsAfterDays, resolve) }}`));
  }
  if (active.length === 0) return resolve(msg({ context: "setting value" })`Off`);
  return formatListPreview(active, resolve);
}

function diffCleanupConflict(
  localValue: unknown,
  fleetValue: unknown,
  resolve: M,
): ReadonlyArray<FleetSettingDiffLine> {
  const local = parseCleanupComposite(localValue);
  const fleet = parseCleanupComposite(fleetValue);
  const lines: FleetSettingDiffLine[] = [];

  const worktreeWeb: FleetSettingWebTarget = {
    path: "/settings/worktrees",
    targetId: "storage-worktrees",
  };
  const keepWhenWeb: FleetSettingWebTarget = {
    path: "/settings/worktrees",
    targetId: "storage-worktree-keep-when",
  };
  const artifactsWeb: FleetSettingWebTarget = {
    path: "/settings/maintenance",
    targetId: "storage-artifacts",
  };

  const localMode = local.worktreeCleanup?.mode ?? null;
  const fleetMode = fleet.worktreeCleanup?.mode ?? null;
  if (localMode !== fleetMode) {
    lines.push({
      id: "cleanup.worktreeCleanup.mode",
      label: resolve(msg("Automatic worktree cleanup")),
      localDisplay: formatWorktreeCleanupMode(local.worktreeCleanup, resolve),
      fleetDisplay: formatWorktreeCleanupMode(fleet.worktreeCleanup, resolve),
      web: worktreeWeb,
    });
  }

  const localRules: Partial<StorageCleanupSettings & WorktreeCleanupRules> = {
    ...local.storageCleanup,
    ...(local.worktreeCleanup?.mode === "custom" ? local.worktreeCleanup.rules : {}),
  };
  const fleetRules: Partial<StorageCleanupSettings & WorktreeCleanupRules> = {
    ...fleet.storageCleanup,
    ...(fleet.worktreeCleanup?.mode === "custom" ? fleet.worktreeCleanup.rules : {}),
  };

  const boolFields: ReadonlyArray<{
    readonly key: "worktreeOnDelete" | "worktreeOnMerge" | "worktreeUnchanged";
    readonly label: string | Msg;
  }> = [
    { key: "worktreeOnDelete", label: msg("Delete worktrees with deleted threads") },
    { key: "worktreeOnMerge", label: msg("Delete merged worktrees") },
    { key: "worktreeUnchanged", label: msg("Delete unchanged worktrees") },
  ];

  for (const field of boolFields) {
    const l = Boolean(localRules[field.key]);
    const f = Boolean(fleetRules[field.key]);
    if (l !== f) {
      lines.push({
        id: `cleanup.${field.key}`,
        label: resolve(field.label),
        localDisplay: formatBool(l, resolve),
        fleetDisplay: formatBool(f, resolve),
        web: worktreeWeb,
      });
    }
  }

  const retentionFields: ReadonlyArray<{
    readonly key:
      | "worktreeAfterDays"
      | "worktreeSettledAfterDays"
      | "browserArtifactsAfterDays"
      | "logsAfterDays";
    readonly label: string | Msg;
    readonly allowZeroImmediate: boolean;
    readonly web: FleetSettingWebTarget;
  }> = [
    {
      key: "worktreeAfterDays",
      label: msg("Delete inactive worktrees"),
      allowZeroImmediate: false,
      web: worktreeWeb,
    },
    {
      key: "worktreeSettledAfterDays",
      label: msg("Delete settled worktrees"),
      allowZeroImmediate: true,
      web: worktreeWeb,
    },
    {
      key: "browserArtifactsAfterDays",
      label: msg("Delete old browser artifacts"),
      allowZeroImmediate: false,
      web: artifactsWeb,
    },
    {
      key: "logsAfterDays",
      label: msg("Delete old rotated logs"),
      allowZeroImmediate: false,
      web: artifactsWeb,
    },
  ];

  for (const field of retentionFields) {
    const l = localRules[field.key] ?? null;
    const f = fleetRules[field.key] ?? null;
    if (l !== f) {
      lines.push({
        id: `cleanup.${field.key}`,
        label: resolve(field.label),
        localDisplay: formatRetentionDays(l, field.allowZeroImmediate, resolve),
        fleetDisplay: formatRetentionDays(f, field.allowZeroImmediate, resolve),
        web: field.web,
      });
    }
  }

  const localKeepWhen = localRules.worktreeKeepWhen ?? "uncommitted-changes";
  const fleetKeepWhen = fleetRules.worktreeKeepWhen ?? "uncommitted-changes";
  if (localKeepWhen !== fleetKeepWhen) {
    lines.push({
      id: "cleanup.worktreeKeepWhen",
      label: resolve(msg("Keep worktrees with local changes")),
      localDisplay: resolve(WORKTREE_KEEP_WHEN_LABELS[localKeepWhen]),
      fleetDisplay: resolve(WORKTREE_KEEP_WHEN_LABELS[fleetKeepWhen]),
      web: keepWhenWeb,
    });
  }

  if (lines.length === 0) {
    lines.push({
      id: "cleanup",
      label: fleetSettingLabel("cleanup", resolve),
      localDisplay: summarizeCleanupValue(localValue, resolve),
      fleetDisplay: summarizeCleanupValue(fleetValue, resolve),
      web: worktreeWeb,
    });
  }

  return lines;
}

function diffWritingStyleConflict(
  localValue: unknown,
  fleetValue: unknown,
  resolve: M,
): ReadonlyArray<FleetSettingDiffLine> {
  const local = (localValue && typeof localValue === "object" ? localValue : {}) as {
    readonly mode?: string;
    readonly customInstructions?: string;
    readonly followChangeRequestTemplates?: boolean;
  };
  const fleet = (fleetValue && typeof fleetValue === "object" ? fleetValue : {}) as {
    readonly mode?: string;
    readonly customInstructions?: string;
    readonly followChangeRequestTemplates?: boolean;
  };
  const styleWeb: FleetSettingWebTarget = {
    path: "/settings/source-control",
    targetId: "source-control-writing-style",
  };
  const templatesWeb: FleetSettingWebTarget = {
    path: "/settings/source-control",
    targetId: "follow-change-request-templates",
  };
  const lines: FleetSettingDiffLine[] = [];

  if (local.mode !== fleet.mode) {
    const formatMode = (mode: string | undefined) =>
      mode && mode in WRITING_STYLE_MODE_LABELS
        ? resolve(WRITING_STYLE_MODE_LABELS[mode]!)
        : (mode ?? resolve(msg("Not set")));
    lines.push({
      id: "sourceControlWritingStyle.mode",
      label: resolve(msg("Commit and pull request writing")),
      localDisplay: formatMode(local.mode),
      fleetDisplay: formatMode(fleet.mode),
      web: styleWeb,
    });
  }

  if (
    Boolean(local.followChangeRequestTemplates ?? true) !==
    Boolean(fleet.followChangeRequestTemplates ?? true)
  ) {
    lines.push({
      id: "sourceControlWritingStyle.followChangeRequestTemplates",
      label: resolve(msg("Follow pull request templates")),
      localDisplay: formatBool(Boolean(local.followChangeRequestTemplates ?? true), resolve),
      fleetDisplay: formatBool(Boolean(fleet.followChangeRequestTemplates ?? true), resolve),
      web: templatesWeb,
    });
  }

  if ((local.customInstructions ?? "") !== (fleet.customInstructions ?? "")) {
    lines.push({
      id: "sourceControlWritingStyle.customInstructions",
      label: resolve(msg("Custom writing instructions")),
      localDisplay: formatTextPreview(local.customInstructions ?? "", resolve),
      fleetDisplay: formatTextPreview(fleet.customInstructions ?? "", resolve),
      web: styleWeb,
    });
  }

  if (lines.length === 0) {
    lines.push({
      id: "sourceControlWritingStyle",
      label: fleetSettingLabel("sourceControlWritingStyle", resolve),
      localDisplay: formatFleetSettingValue(
        "sourceControlWritingStyle",
        localValue,
        resolve,
        fleetValue,
      ),
      fleetDisplay: formatFleetSettingValue(
        "sourceControlWritingStyle",
        fleetValue,
        resolve,
        localValue,
      ),
      web: styleWeb,
    });
  }

  return lines;
}

export function describeFleetJoinConflict(
  conflict: FleetSettingsJoinConflict,
  options?: {
    readonly liveFleetValue?: unknown;
    readonly resolve?: M;
  },
): FleetJoinConflictView {
  const resolve = options?.resolve ?? mSource;
  const effectiveFleetValue =
    options?.liveFleetValue !== undefined ? options.liveFleetValue : conflict.fleetValue;
  const title = fleetSettingLabel(conflict.entryKey, resolve);
  const web = fleetSettingWebTarget(conflict.entryKey);

  let lines: ReadonlyArray<FleetSettingDiffLine>;
  if (conflict.entryKey === "cleanup") {
    lines = diffCleanupConflict(conflict.localValue, effectiveFleetValue, resolve);
  } else if (conflict.entryKey === "sourceControlWritingStyle") {
    lines = diffWritingStyleConflict(conflict.localValue, effectiveFleetValue, resolve);
  } else {
    lines = [
      {
        id: conflict.entryKey,
        label: title,
        localDisplay: formatFleetSettingValue(
          conflict.entryKey,
          conflict.localValue,
          resolve,
          effectiveFleetValue,
        ),
        fleetDisplay: formatFleetSettingValue(
          conflict.entryKey,
          effectiveFleetValue,
          resolve,
          conflict.localValue,
        ),
        ...(web !== undefined ? { web } : {}),
      },
    ];
  }

  return {
    entryKey: conflict.entryKey,
    title,
    destructive: conflict.destructive,
    ...(web !== undefined ? { web } : {}),
    lines,
  };
}
