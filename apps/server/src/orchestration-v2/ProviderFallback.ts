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
  readonly optionId: "effort" | "thought_level" | "reasoningEffort";
}

const FALLBACK_LADDERS: Readonly<Record<string, ReadonlyArray<FallbackCandidateSpec>>> = {
  codex: [
    { driver: "claudeAgent", model: "claude-opus-5-5", optionId: "effort" },
    { driver: "antigravity", model: "gemini-4-neon", optionId: "thought_level" },
  ],
  claudeAgent: [
    { driver: "antigravity", model: "gemini-4-neon", optionId: "thought_level" },
    { driver: "codex", model: "gpt-6.3-astra", optionId: "reasoningEffort" },
  ],
  antigravity: [
    { driver: "claudeAgent", model: "claude-opus-5-5", optionId: "effort" },
    { driver: "codex", model: "gpt-6.3-astra", optionId: "reasoningEffort" },
  ],
};

const DEFAULT_FALLBACK_LADDER: ReadonlyArray<FallbackCandidateSpec> = [
  { driver: "claudeAgent", model: "claude-opus-5-5", optionId: "effort" },
  { driver: "antigravity", model: "gemini-4-neon", optionId: "thought_level" },
];

type EffortTier = "xhigh" | "high" | "medium";

function effortTierFromSelection(selection: ModelSelection): EffortTier {
  const raw = selection.options?.find(
    (option) =>
      option.id === "reasoningEffort" || option.id === "effort" || option.id === "thought_level",
  )?.value;
  if (typeof raw !== "string") return "high";
  const normalized = raw.toLowerCase();
  if (
    normalized === "max" ||
    normalized === "xhigh" ||
    normalized === "ultra" ||
    normalized === "ultrathink" ||
    normalized === "persistent"
  ) {
    return "xhigh";
  }
  if (normalized === "high") return "high";
  return "medium";
}

function desiredOptionValue(optionId: FallbackCandidateSpec["optionId"], tier: EffortTier): string {
  if (optionId === "thought_level") {
    return tier === "medium" ? "medium" : "high";
  }
  return tier;
}

function resolveOptionForModel(
  model: ServerProviderModel,
  optionId: FallbackCandidateSpec["optionId"],
  tier: EffortTier,
): ReadonlyArray<ModelOptionEntry> | undefined {
  const preferred = desiredOptionValue(optionId, tier);
  const descriptors = model.capabilities?.optionDescriptors;
  if (descriptors === undefined) {
    return [{ id: optionId, value: preferred }];
  }
  const descriptor = descriptors.find((item) => item.id === optionId);
  if (descriptor === undefined) return undefined;
  if (descriptor.type !== "select") {
    return [{ id: optionId, value: preferred }];
  }
  const allowed = descriptor.options.map((entry) => entry.id);
  if (allowed.includes(preferred)) {
    return [{ id: optionId, value: preferred }];
  }
  for (const fallbackValue of ["high", "medium", "low"]) {
    if (allowed.includes(fallbackValue)) {
      return [{ id: optionId, value: fallbackValue }];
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

function selectionKey(providerInstanceId: string, model: string): string {
  return `${providerInstanceId}:${model}`;
}

export interface SelectedFallbackTarget {
  readonly modelSelection: ModelSelection;
  readonly label: string;
}

/**
 * Picks the next healthy fallback `ModelSelection` for a failed run, skipping the failed
 * provider's driver and any `(instanceId, model)` already tried in the same failure chain.
 */
export function selectFallbackModelSelection(input: {
  readonly failedSelection: ModelSelection;
  readonly failedDriver: string | null;
  readonly triedKeys: ReadonlySet<string>;
  readonly providers: ReadonlyArray<ServerProvider>;
}): SelectedFallbackTarget | null {
  const ladder =
    (input.failedDriver !== null ? FALLBACK_LADDERS[input.failedDriver] : undefined) ??
    DEFAULT_FALLBACK_LADDER;
  const tier = effortTierFromSelection(input.failedSelection);

  for (const spec of ladder) {
    if (input.failedDriver !== null && spec.driver === input.failedDriver) continue;
    for (const provider of input.providers) {
      if (provider.driver !== spec.driver || !isProviderReadyForFallback(provider)) continue;
      const matchedModel = findMatchingModel(provider, spec.model);
      if (matchedModel === undefined) continue;
      if (input.triedKeys.has(selectionKey(provider.instanceId, matchedModel.slug))) continue;
      const options = resolveOptionForModel(matchedModel, spec.optionId, tier);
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
  thread: Pick<ProjectionStore.ProjectionLimitRecoveryCandidate, "id" | "lineage">,
): boolean {
  if (IdAllocator.isDelegatedTaskThread(thread.id)) return false;
  if (thread.lineage?.relationshipToParent === "subagent") return false;
  if (thread.lineage?.workflowStep === true) return false;
  return true;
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
  readonly nowMs: number;
}): OrchestrationV2Command | null {
  const { thread, latestRun, chainRuns, providers, nowMs } = input;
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
    !isAutoFallbackEligibleThread(thread)
  ) {
    return null;
  }

  const completedAtMs = DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt);
  if (
    !Number.isFinite(completedAtMs) ||
    nowMs - completedAtMs > MAX_AUTO_FALLBACK_AGE_MS ||
    completedAtMs > nowMs + 60_000
  ) {
    return null;
  }

  const triedKeys = new Set<string>();
  let fallbackHops = 0;
  const runsById = new Map(chainRuns.map((run) => [run.id, run]));
  for (const run of chainRuns) {
    triedKeys.add(selectionKey(run.modelSelection.instanceId, run.modelSelection.model));
    const parentRun =
      run.usageLimitContinuationOfRunId === undefined
        ? undefined
        : runsById.get(run.usageLimitContinuationOfRunId);
    if (
      parentRun !== undefined &&
      (parentRun.modelSelection.instanceId !== run.modelSelection.instanceId ||
        parentRun.modelSelection.model !== run.modelSelection.model)
    ) {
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
    providers,
  });
  if (selected === null) return null;

  const failedModelLabel =
    failedProvider?.models.find((m) => m.slug === latestRun.modelSelection.model)?.name ??
    latestRun.modelSelection.model;
  const reasonLabel = usageLimit ? "hitting a usage limit" : "provider overload";

  return {
    type: "message.dispatch",
    commandId: CommandId.make(
      `provider-fallback:${thread.id}:${thread.latestRunId}:${selected.modelSelection.instanceId}:${selected.modelSelection.model}`,
    ),
    messageId: MessageId.make(`provider-fallback:${thread.id}:${thread.latestRunId}`),
    threadId: thread.id,
    modelSelection: selected.modelSelection,
    usageLimitContinuationOfRunId: thread.latestRunId,
    text: `Switched from ${failedModelLabel} to ${selected.label} after ${reasonLabel}. Continue where you left off.`,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}
