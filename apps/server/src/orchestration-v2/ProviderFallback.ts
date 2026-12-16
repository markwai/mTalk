import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import type * as ProjectionStore from "./ProjectionStore.ts";

type ModelOptionEntry = NonNullable<ModelSelection["options"]>[number];

/** Maximum number of automatic model switches on a single failure chain before stopping. */
export const MAX_AUTO_FALLBACK_HOPS = 2;

/** Never auto-switch a thread whose failure is older than this (prevents resurrecting stale runs). */
export const MAX_AUTO_FALLBACK_AGE_MS = 15 * 60 * 1000;

interface FallbackCandidateSpec {
  readonly driver: string;
  readonly model: string;
  readonly optionIds: ReadonlyArray<string>;
}

const FALLBACK_LADDERS: Readonly<Record<string, ReadonlyArray<FallbackCandidateSpec>>> = {
  codex: [
    { driver: "claudeAgent", model: "claude-opus-5-5", optionIds: ["effort"] },
    {
      driver: "antigravity",
      model: "gemini-4-neon",
      optionIds: ["thought_level", "thinking_level"],
    },
  ],
  claudeAgent: [
    {
      driver: "antigravity",
      model: "gemini-4-neon",
      optionIds: ["thought_level", "thinking_level"],
    },
    { driver: "codex", model: "gpt-6.3-astra", optionIds: ["reasoningEffort"] },
  ],
  antigravity: [
    { driver: "claudeAgent", model: "claude-opus-5-5", optionIds: ["effort"] },
    { driver: "codex", model: "gpt-6.3-astra", optionIds: ["reasoningEffort"] },
  ],
};

const DEFAULT_FALLBACK_LADDER: ReadonlyArray<FallbackCandidateSpec> = [
  { driver: "claudeAgent", model: "claude-opus-5-5", optionIds: ["effort"] },
  {
    driver: "antigravity",
    model: "gemini-4-neon",
    optionIds: ["thought_level", "thinking_level"],
  },
];

const REASONING_OPTION_IDS: ReadonlySet<string> = new Set([
  "reasoningEffort",
  "effort",
  "thought_level",
  "thinking_level",
]);

type EffortTier = "xhigh" | "high" | "medium" | "low";

function effortTierFromSelection(selection: ModelSelection): EffortTier {
  const raw = selection.options?.find((option) => REASONING_OPTION_IDS.has(option.id))?.value;
  if (typeof raw !== "string") return "high";
  const normalized = raw.toLowerCase();
  if (
    normalized === "max" ||
    normalized === "xhigh" ||
    normalized === "ultra" ||
    normalized === "ultrathink" ||
    normalized === "ultracode" ||
    normalized === "persistent"
  ) {
    return "xhigh";
  }
  if (normalized === "high" || normalized === "default") return "high";
  if (normalized === "low") return "low";
  return "medium";
}

function desiredOptionValue(driver: string, tier: EffortTier): string {
  if (driver === "antigravity") {
    return tier === "xhigh" ? "high" : tier;
  }
  return tier;
}

function resolveOptionForModel(
  model: ServerProviderModel,
  driver: string,
  optionIds: ReadonlyArray<string>,
  tier: EffortTier,
): ReadonlyArray<ModelOptionEntry> | undefined {
  const preferred = desiredOptionValue(driver, tier);
  const descriptors = model.capabilities?.optionDescriptors;
  if (descriptors === undefined) {
    const fallbackId = optionIds[0];
    return fallbackId === undefined ? undefined : [{ id: fallbackId, value: preferred }];
  }
  const descriptor =
    descriptors.find((item) => item.role === "reasoning") ??
    descriptors.find((item) => optionIds.includes(item.id));
  if (descriptor === undefined) return undefined;
  if (descriptor.type !== "select") {
    return [{ id: descriptor.id, value: preferred }];
  }
  const allowed = descriptor.options.map((entry) => entry.id);
  if (allowed.includes(preferred)) {
    return [{ id: descriptor.id, value: preferred }];
  }
  for (const fallbackValue of ["high", "medium", "low"]) {
    if (allowed.includes(fallbackValue)) {
      return [{ id: descriptor.id, value: fallbackValue }];
    }
  }
  return undefined;
}

function isProviderReadyForFallback(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    provider.status !== "error" &&
    provider.status !== "disabled" &&
    provider.auth.status !== "unauthenticated" &&
    provider.availability !== "unavailable"
  );
}

function findMatchingModel(
  provider: ServerProvider,
  modelSlug: string,
): ServerProviderModel | undefined {
  return provider.models.find(
    (model) => model.slug === modelSlug || (model.aliases?.includes(modelSlug) ?? false),
  );
}

export function fallbackTargetKey(providerInstanceId: string, model: string): string {
  return `${providerInstanceId}:${model}`;
}

export interface SelectedFallbackTarget {
  readonly modelSelection: ModelSelection;
  readonly label: string;
}

/**
 * Picks the next healthy fallback `ModelSelection` for a failed run, skipping the failed
 * provider's driver, any provider instance/driver already tried in the failure chain, and any
 * `(instanceId, model)` already rejected or tried.
 */
export function selectFallbackModelSelection(input: {
  readonly failedSelection: ModelSelection;
  readonly failedDriver: string | null;
  readonly triedKeys: ReadonlySet<string>;
  readonly triedInstanceIds?: ReadonlySet<string>;
  readonly triedDrivers?: ReadonlySet<string>;
  readonly providers: ReadonlyArray<ServerProvider>;
}): SelectedFallbackTarget | null {
  const ladder =
    (input.failedDriver !== null ? FALLBACK_LADDERS[input.failedDriver] : undefined) ??
    DEFAULT_FALLBACK_LADDER;
  const tier = effortTierFromSelection(input.failedSelection);

  for (const spec of ladder) {
    if (input.failedDriver !== null && spec.driver === input.failedDriver) continue;
    if (input.triedDrivers?.has(spec.driver)) continue;
    for (const provider of input.providers) {
      if (provider.driver !== spec.driver || !isProviderReadyForFallback(provider)) continue;
      if (input.triedInstanceIds?.has(provider.instanceId)) continue;
      const matchedModel = findMatchingModel(provider, spec.model);
      if (matchedModel === undefined) continue;
      if (input.triedKeys.has(fallbackTargetKey(provider.instanceId, matchedModel.slug))) continue;
      const options = resolveOptionForModel(matchedModel, spec.driver, spec.optionIds, tier);
      return {
        modelSelection: {
          instanceId: provider.instanceId,
          model: matchedModel.slug,
          ...(options === undefined ? {} : { options }),
        },
        label: matchedModel.name || matchedModel.slug,
      };
    }
  }
  return null;
}

export function isAutoFallbackEligibleThread(
  thread: Pick<
    ProjectionStore.ProjectionLimitRecoveryCandidate,
    "id" | "lineage" | "delegatedFrom"
  >,
): boolean {
  if (IdAllocator.isDelegatedTaskThread(thread.id)) return false;
  if (thread.delegatedFrom != null) return false;
  if (thread.lineage?.relationshipToParent === "subagent") return false;
  if (thread.lineage?.workflowStep === true) return false;
  if (thread.lineage?.sideChat === true) return false;
  return true;
}

export function isRecentEnoughForAutoFallback(
  thread: Pick<
    ProjectionStore.ProjectionLimitRecoveryCandidate,
    "latestRunCompletedAt" | "updatedAt"
  >,
  nowMs: number,
): boolean {
  const completedAtMs = DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt);
  return (
    Number.isFinite(completedAtMs) &&
    nowMs - completedAtMs <= MAX_AUTO_FALLBACK_AGE_MS &&
    completedAtMs <= nowMs + 60_000
  );
}

/**
 * Builds an immediate `message.dispatch` command that switches a failed top-level thread to its
 * next available fallback provider/model, or returns `null` when ineligible or hops are exhausted.
 */
export function providerFallbackCommand(input: {
  readonly thread: ProjectionStore.ProjectionLimitRecoveryCandidate;
  readonly latestRun: OrchestrationV2Run;
  readonly chainRuns: ReadonlyArray<OrchestrationV2Run>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly excludedKeys?: ReadonlySet<string>;
  readonly nowMs: number;
}): OrchestrationV2Command | null {
  const { thread, latestRun, chainRuns, providers, excludedKeys, nowMs } = input;
  const overload = thread.providerRecoveryKind === "provider_overload";
  const usageLimit = thread.lastErrorClass === "usage_limit";
  if (
    thread.status !== "failed" ||
    (!overload && !usageLimit) ||
    !thread.latestRunId ||
    latestRun.id !== thread.latestRunId ||
    latestRun.status !== "failed" ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs) ||
    !isAutoFallbackEligibleThread(thread) ||
    !isRecentEnoughForAutoFallback(thread, nowMs)
  ) {
    return null;
  }

  const triedKeys = new Set<string>(excludedKeys);
  const triedInstanceIds = new Set<string>();
  const triedDrivers = new Set<string>();
  let fallbackHops = 0;
  for (const run of chainRuns) {
    triedKeys.add(fallbackTargetKey(run.modelSelection.instanceId, run.modelSelection.model));
    triedInstanceIds.add(run.modelSelection.instanceId);
    const runProvider = providers.find(
      (provider) => provider.instanceId === run.modelSelection.instanceId,
    );
    if (runProvider !== undefined) {
      triedDrivers.add(runProvider.driver);
    }
    if (run.providerFallbackOfRunId !== undefined) {
      fallbackHops += 1;
    }
  }
  if (fallbackHops >= MAX_AUTO_FALLBACK_HOPS) return null;

  const failedProvider = providers.find(
    (provider) => provider.instanceId === latestRun.modelSelection.instanceId,
  );
  const failedDriver = failedProvider?.driver ?? null;
  const selected = selectFallbackModelSelection({
    failedSelection: latestRun.modelSelection,
    failedDriver,
    triedKeys,
    triedInstanceIds,
    triedDrivers,
    providers,
  });
  if (selected === null) return null;

  const failedModelLabel =
    failedProvider?.models.find((m) => m.slug === latestRun.modelSelection.model)?.name ??
    latestRun.modelSelection.model;
  const reasonLabel = usageLimit ? "hitting a usage limit" : "provider overload";
  const dispatchIdentity = `provider-fallback:${thread.id}:${thread.latestRunId}:${selected.modelSelection.instanceId}:${selected.modelSelection.model}`;

  return {
    type: "message.dispatch",
    commandId: CommandId.make(dispatchIdentity),
    messageId: MessageId.make(dispatchIdentity),
    threadId: thread.id,
    modelSelection: selected.modelSelection,
    providerFallbackOfRunId: thread.latestRunId,
    text: `Switched from ${failedModelLabel} to ${selected.label} after ${reasonLabel}. Continue where you left off.`,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}
