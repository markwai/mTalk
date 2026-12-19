import type {
  EnvironmentId,
  ModelSelection,
  PodOrganizerStatus,
  PodSortOrder,
  ServerProvider,
  ServerSettings,
} from "@t3tools/contracts";
import { msg, type M } from "gt-i18n";

import type { EnvironmentThreadShell } from "../state/models.ts";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  type ThreadListRowStatusInput,
  type ThreadListStatus,
} from "../state/threadStatus.ts";
import { effectiveSnoozed } from "../state/threadSettled.ts";
import { toSortableTimestamp } from "../state/threadSort.ts";
import { isPodOrchestratorThread } from "@t3tools/shared/mtalk/pods";

export function choosePodOrganizer(
  machines: readonly { readonly id: EnvironmentId; readonly status: PodOrganizerStatus }[],
  operable: ReadonlySet<EnvironmentId>,
) {
  const ordered = machines
    .filter((m) => m.status.mode !== undefined && operable.has(m.id))
    .slice()
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return (
    ordered.find((m) => m.status.mode === "pinned") ??
    ordered.find((m) => m.status.mode === "auto" && m.status.selection) ??
    ordered.find((m) => m.status.state === "ready") ??
    ordered.find((m) => m.status.state === "paused") ??
    ordered.find((m) => m.status.mode === "auto") ??
    ordered.find((m) => m.status.mode === "manual")
  );
}

export function podOrganizerOptions(status: PodOrganizerStatus, resolve: M) {
  type Setting = ServerSettings["workstreamModelSelection"];
  const options: { id: string; label: string; value: Setting }[] = [
    { id: "auto", label: resolve(msg`Auto · small plan models only`), value: null },
    { id: "manual", label: resolve(msg`Manual · no automatic topic grouping`), value: "manual" },
  ];
  const key = (selection: NonNullable<PodOrganizerStatus["selection"]>) =>
    JSON.stringify([selection.instanceId, selection.model]);
  const selected =
    status.mode === "pinned" && status.selection ? key(status.selection) : (status.mode ?? "auto");
  let current = "";
  let reason: string | null = null;
  for (const model of status.models ?? []) {
    const id = key(model.selection);
    const cost = model.rates
      ? resolve(
          msg`Est. $${{ input: model.rates.input }} in / $${{ output: model.rates.output }} out per million tokens`,
        )
      : model.economical
        ? resolve(msg`Uses plan quota`)
        : resolve(msg`Price unknown · may incur charges`);
    const unavailable =
      model.reason === "quota" || model.reason === "retry"
        ? resolve(msg`Usage limit`)
        : model.reason
          ? resolve(msg`Unavailable`)
          : "";
    const provider =
      model.provider === model.selection.instanceId
        ? model.provider
        : `${model.provider} (${model.selection.instanceId})`;
    const name =
      model.label === model.selection.model
        ? model.label
        : `${model.label} (${model.selection.model})`;
    const label = [name, provider, cost, unavailable].filter(Boolean).join(" · ");
    options.push({
      id,
      label,
      value: { instanceId: model.selection.instanceId, model: model.selection.model },
    });
    if (status.selection && id === key(status.selection)) {
      current = label;
      reason = model.reason;
    }
  }
  const retry =
    status.unavailableUntil && Number.isFinite(Date.parse(status.unavailableUntil))
      ? new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" }).format(
          Date.parse(status.unavailableUntil),
        )
      : null;
  const summary =
    status.mode === "manual"
      ? resolve(msg`Automatic topic grouping is off on this machine.`)
      : status.state === "unconfigured"
        ? resolve(
            msg`Group threads manually, or connect a plan or choose a model for automatic Pod grouping.`,
          )
        : status.state === "paused"
          ? [
              current || status.model,
              resolve(msg`Paused`),
              retry
                ? resolve(msg`Retry after ${{ time: retry }}`)
                : reason === "quota"
                  ? resolve(msg`Waiting for quota to reset`)
                  : resolve(msg`Reconnect or choose another model`),
            ]
              .filter(Boolean)
              .join(" · ")
          : current || status.model;
  return {
    options,
    selected,
    summary,
    warning: resolve(
      msg`Auto uses small first-party plan models. Choosing a specific model may use quota or incur charges for background Pod grouping.`,
    ),
  };
}

export function pickPodOrchestratorEnvironment(input: {
  readonly memberEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly operableEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly primaryEnvironmentId: EnvironmentId | null;
}): EnvironmentId | null {
  const counts = new Map<EnvironmentId, number>();
  for (const id of input.memberEnvironmentIds) {
    if (!input.operableEnvironmentIds.has(id)) continue;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  if (counts.size > 0) {
    let best: EnvironmentId | null = null;
    let bestCount = -1;
    for (const [id, count] of counts) {
      if (count > bestCount || (count === bestCount && (best === null || id < best))) {
        best = id;
        bestCount = count;
      }
    }
    if (best) return best;
  }
  if (input.primaryEnvironmentId && input.operableEnvironmentIds.has(input.primaryEnvironmentId)) {
    return input.primaryEnvironmentId;
  }
  return [...input.operableEnvironmentIds][0] ?? null;
}

function isUsablePodProvider(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    provider.availability !== "unavailable" &&
    (provider.status === "ready" || provider.status === "warning") &&
    provider.auth.status !== "unauthenticated"
  );
}

function selectionMatchesUsableProvider(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
): boolean {
  const provider = providers.find((p) => p.instanceId === selection.instanceId);
  if (!provider || !isUsablePodProvider(provider)) return false;
  if (provider.models.length === 0) return true;
  return provider.models.some(
    (model) => model.slug === selection.model || model.aliases?.includes(selection.model),
  );
}

export function resolvePodFallbackModel(
  settings: ServerSettings | null | undefined,
  providers: ReadonlyArray<ServerProvider>,
  fallback?: ModelSelection | null,
): ModelSelection | null {
  const saved = settings?.defaultModelSelection ?? null;
  if (providers.length === 0) {
    return saved ?? fallback ?? null;
  }
  if (saved && selectionMatchesUsableProvider(saved, providers)) {
    return saved;
  }
  for (const provider of providers) {
    if (!isUsablePodProvider(provider)) continue;
    const picked =
      provider.models.find((model) => model.isDefault && !model.isLegacy) ??
      provider.models.find((model) => !model.isLegacy) ??
      provider.models[0];
    if (picked) return { instanceId: provider.instanceId, model: picked.slug };
  }
  if (fallback && selectionMatchesUsableProvider(fallback, providers)) {
    return fallback;
  }
  return null;
}

const POD_ATTENTION_STATUSES = new Set<ThreadListStatus>([
  "input",
  "action",
  "approval",
  "request",
  "failed",
  "limited",
]);

const POD_WORKING_STATUSES = new Set<ThreadListStatus>(["preparing", "working", "waiting"]);

// Keeps a thread's most recent completed timestamp across follow-up turns in this session,
// because `latestRun` only holds the active run while a follow-up turn is in progress.
const MAX_OBSERVED_DONE_ENTRIES = 4096;
const lastObservedPodDoneAtMs = new Map<string, number>();

export function __resetObservedPodDoneTimestampsForTests(): void {
  lastObservedPodDoneAtMs.clear();
}

function recordObservedPodDoneAtMs(key: string, completedAtMs: number): number {
  const prev = lastObservedPodDoneAtMs.get(key);
  const next = prev === undefined ? completedAtMs : Math.max(prev, completedAtMs);
  if (prev === undefined && lastObservedPodDoneAtMs.size >= MAX_OBSERVED_DONE_ENTRIES) {
    const oldestKey = lastObservedPodDoneAtMs.keys().next().value;
    if (oldestKey !== undefined) lastObservedPodDoneAtMs.delete(oldestKey);
  }
  lastObservedPodDoneAtMs.set(key, next);
  return next;
}

export type PodStatusThread = ThreadListRowStatusInput & {
  readonly id?: string | undefined;
  readonly environmentId?: EnvironmentId | undefined;
};

export function isPodThreadAttention(thread: PodStatusThread): boolean {
  const status = resolveThreadListRowStatus(thread);
  if (POD_ATTENTION_STATUSES.has(status)) return true;
  return status === "ready" && hasUnseenCompletion(thread);
}

export function isPodThreadWorking(thread: PodStatusThread): boolean {
  return POD_WORKING_STATUSES.has(resolveThreadListRowStatus(thread));
}

export function summarizePodHeading<T extends PodStatusThread>(
  members: readonly T[],
  orchestrator?: T | null,
): { readonly attentionCount: number; readonly allWorking: boolean } {
  const seen = new Set<string>();
  let attentionCount = 0;
  const countThread = (thread: T) => {
    const key = thread.id !== undefined ? `${thread.environmentId ?? ""}:${thread.id}` : undefined;
    if (key !== undefined) {
      if (seen.has(key)) return;
      seen.add(key);
    }
    if (isPodThreadAttention(thread)) attentionCount += 1;
  };
  for (const member of members) countThread(member);
  if (orchestrator) countThread(orchestrator);

  const allWorking =
    attentionCount === 0 &&
    (members.length > 0
      ? members.every((member) => isPodThreadWorking(member))
      : orchestrator != null && isPodThreadWorking(orchestrator));

  return { attentionCount, allWorking };
}

export function collectPodOrchestrators<
  T extends {
    readonly id: string;
    readonly updatedAt?: string | undefined;
    readonly archivedAt?: string | null | undefined;
    readonly deletedAt?: string | null | undefined;
    readonly group?: { readonly id: string } | null | undefined;
  },
>(threads: readonly T[]): Map<string, T> {
  const map = new Map<string, T>();
  for (const thread of threads) {
    if (thread.archivedAt != null || thread.deletedAt != null || !thread.group?.id) continue;
    if (!isPodOrchestratorThread(thread)) continue;
    const prev = map.get(thread.group.id);
    if (!prev || (thread.updatedAt ?? "") > (prev.updatedAt ?? "")) {
      map.set(thread.group.id, thread);
    }
  }
  return map;
}

export function summarizePodHeadingsBySection(input: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly orchestratorsByGroupId: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly now: string;
  readonly queuedThreadKeys?: ReadonlySet<string> | undefined;
}): Map<string, { readonly attentionCount: number; readonly allWorking: boolean }> {
  const bySectionGroup = new Map<string, EnvironmentThreadShell[]>();
  for (const thread of input.threads) {
    if (thread.archivedAt != null || !thread.group?.id) continue;
    const key = `${thread.environmentId}:${thread.id}`;
    const snoozed = effectiveSnoozed(thread, { now: input.now });
    const settled =
      thread.settledOverride === "settled" && input.queuedThreadKeys?.has(key) !== true;
    const section = snoozed
      ? "snoozed"
      : settled
        ? "settled"
        : thread.pinnedAt != null
          ? "pinned"
          : "active";
    const headingKey = `group:${section}:${thread.group.id}`;
    let list = bySectionGroup.get(headingKey);
    if (!list) {
      list = [];
      bySectionGroup.set(headingKey, list);
    }
    list.push(thread);
  }
  const map = new Map<string, { readonly attentionCount: number; readonly allWorking: boolean }>();
  for (const [headingKey, members] of bySectionGroup) {
    const groupId = members[0]?.group?.id;
    const orch = groupId ? (input.orchestratorsByGroupId.get(groupId) ?? null) : null;
    map.set(headingKey, summarizePodHeading(members, orch));
  }
  return map;
}

export type PodSortableThread = ThreadListRowStatusInput &
  Pick<
    EnvironmentThreadShell,
    | "id"
    | "environmentId"
    | "createdAt"
    | "updatedAt"
    | "unsettledAt"
    | "pendingUserInputAt"
    | "group"
  >;

export function podThreadDoneTimestampMs(thread: PodSortableThread): number {
  const key = `${thread.environmentId}:${thread.id}`;
  const completedMs = toSortableTimestamp(thread.latestRun?.completedAt ?? undefined);
  const status = resolveThreadListRowStatus(thread);
  const needsAttention = POD_ATTENTION_STATUSES.has(status);
  const attentionMs = needsAttention
    ? Math.max(
        toSortableTimestamp(thread.pendingUserInputAt ?? undefined) ?? 0,
        toSortableTimestamp(thread.updatedAt) ?? 0,
      )
    : 0;

  if (completedMs !== null) {
    const remembered = recordObservedPodDoneAtMs(key, completedMs);
    return Math.max(remembered, attentionMs);
  }
  if (needsAttention) {
    return Math.max(
      attentionMs,
      lastObservedPodDoneAtMs.get(key) ?? 0,
      toSortableTimestamp(thread.createdAt) ?? 0,
    );
  }
  if (POD_WORKING_STATUSES.has(status)) {
    const remembered = lastObservedPodDoneAtMs.get(key);
    if (remembered !== undefined) return remembered;
  }
  return Math.max(
    toSortableTimestamp(thread.unsettledAt ?? undefined) ?? 0,
    toSortableTimestamp(thread.createdAt) ?? 0,
  );
}

export function sortPodsActiveThreads<T extends PodSortableThread>(input: {
  readonly threads: readonly T[];
  readonly sortOrder: PodSortOrder;
  readonly orchestratorsByGroupId?: ReadonlyMap<string, T> | undefined;
  readonly resolveLastVisitedAt?: ((thread: T) => string | null | undefined) | undefined;
}): T[] {
  if (input.threads.length < 2) return [...input.threads];

  const withVisited = (thread: T): T => {
    if (!input.resolveLastVisitedAt) return thread;
    const lastVisitedAt = input.resolveLastVisitedAt(thread);
    return lastVisitedAt === thread.lastVisitedAt ? thread : { ...thread, lastVisitedAt };
  };

  interface ScoredThread {
    readonly thread: T;
    readonly attention: boolean;
    readonly doneAtMs: number;
  }

  const score = (thread: T): ScoredThread => {
    const evaluated = withVisited(thread);
    return {
      thread,
      attention: isPodThreadAttention(evaluated),
      doneAtMs: podThreadDoneTimestampMs(evaluated),
    };
  };

  const compareScored = (left: ScoredThread, right: ScoredThread): number => {
    if (input.sortOrder === "unread_first" && left.attention !== right.attention) {
      return left.attention ? -1 : 1;
    }
    return (
      right.doneAtMs - left.doneAtMs ||
      left.thread.id.localeCompare(right.thread.id) ||
      left.thread.environmentId.localeCompare(right.thread.environmentId)
    );
  };

  interface SortUnit {
    readonly key: string;
    readonly members: ScoredThread[];
    readonly hasAttention: boolean;
    readonly doneAtMs: number;
  }

  const grouped = new Map<string, ScoredThread[]>();
  const units: SortUnit[] = [];

  for (const thread of input.threads) {
    const scored = score(thread);
    const groupId = thread.group?.id;
    if (!groupId) {
      units.push({
        key: `thread:${thread.environmentId}:${thread.id}`,
        members: [scored],
        hasAttention: scored.attention,
        doneAtMs: scored.doneAtMs,
      });
      continue;
    }
    let list = grouped.get(groupId);
    if (!list) {
      list = [];
      grouped.set(groupId, list);
    }
    list.push(scored);
  }

  for (const [groupId, members] of grouped) {
    members.sort(compareScored);
    const orchestrator = input.orchestratorsByGroupId?.get(groupId);
    const orchScored = orchestrator ? score(orchestrator) : null;
    let hasAttention = orchScored?.attention ?? false;
    let doneAtMs = orchScored?.doneAtMs ?? Number.NEGATIVE_INFINITY;
    for (const member of members) {
      if (member.attention) hasAttention = true;
      if (member.doneAtMs > doneAtMs) doneAtMs = member.doneAtMs;
    }
    units.push({
      key: `group:${groupId}`,
      members,
      hasAttention,
      doneAtMs,
    });
  }

  units.sort((left, right) => {
    if (input.sortOrder === "unread_first" && left.hasAttention !== right.hasAttention) {
      return left.hasAttention ? -1 : 1;
    }
    return right.doneAtMs - left.doneAtMs || left.key.localeCompare(right.key);
  });

  return units.flatMap((unit) => unit.members.map((member) => member.thread));
}
