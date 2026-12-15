import {
  dictionary,
  snapshotMember,
  workstreamGoal,
} from "@t3tools/client-runtime/mtalk/workstreamModel";
import { goalMap, threadKey, type Workstream } from "@t3tools/client-runtime/mtalk/workstreams";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  WORKSTREAM_SUGGESTION_THREAD_LIMIT,
  resolveProjectProviderInstanceEnabled,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ServerProvider,
  type ServerSettings,
  type WorkstreamBrief,
  type WorkstreamDigest,
  type WorkstreamGoalLine,
  type WorkstreamSendReceipt,
  type WorkstreamSendTarget,
  type WorkstreamSuggestion,
  type WorkstreamThread,
} from "@t3tools/contracts";
import { workstreamLeadName } from "@t3tools/shared/mtalk/workstreamChat";

export const MAX_SNAPSHOT_MEMBERS = 300;
export const MAX_STORED_RECEIPTS = 20;

/** Merges server receipts with in-memory ones; returns `prior` unchanged if nothing differed. */
export function mergeWorkstreamReceipts(
  prior: readonly WorkstreamSendReceipt[],
  incoming: readonly WorkstreamSendReceipt[],
): readonly WorkstreamSendReceipt[] {
  const byId = new Map<string, WorkstreamSendReceipt>();
  for (const r of incoming) byId.set(r.sendId, r);
  for (const r of prior) {
    if (!byId.has(r.sendId)) byId.set(r.sendId, r);
  }
  const merged = [...byId.values()]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, MAX_STORED_RECEIPTS);
  if (
    merged.length === prior.length &&
    merged.every(
      (r, i) =>
        r.sendId === prior[i]!.sendId &&
        r.status === prior[i]!.status &&
        r.createdAt === prior[i]!.createdAt &&
        r.threadId === prior[i]!.threadId &&
        r.why === prior[i]!.why &&
        r.title === prior[i]!.title,
    )
  ) {
    return prior;
  }
  return merged;
}

/** Review drafts count only the lane's visible PR links, including settled threads. */
export function resolveWorkstreamMainProjectId(input: {
  readonly machine: EnvironmentId;
  readonly workstream: Pick<Workstream, "threads">;
  readonly reviewLane?: Workstream["lanes"][number] | undefined;
  readonly shells: readonly Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId">[];
  readonly projects: readonly Pick<EnvironmentProject, "environmentId" | "id" | "archivedAt">[];
}): ProjectId | null {
  const counts = new Map<ProjectId, number>();
  for (const t of input.reviewLane?.linkedThreads ?? input.workstream.threads) {
    if (t.scheduled || t.environmentId !== input.machine) continue;
    const shell = input.shells.find(
      (s) => s.environmentId === t.environmentId && s.id === t.threadId,
    );
    if (!shell) continue;
    const project = input.projects.find(
      (p) => p.environmentId === input.machine && p.id === shell.projectId,
    );
    if (!project || (input.reviewLane && project.archivedAt)) continue;
    counts.set(shell.projectId, (counts.get(shell.projectId) ?? 0) + 1);
  }
  let best: ProjectId | null = null;
  let bestCount = 0;
  for (const [projectId, count] of counts.entries()) {
    if (count > bestCount) {
      best = projectId;
      bestCount = count;
    }
  }
  return best;
}

/** Builds bounded snapshot members with peer-link-aware reachability matching web Chat.tsx. */
export function buildWorkstreamSnapshotMembers(input: {
  readonly workstream: Pick<Workstream, "threads">;
  readonly machine: EnvironmentId;
  readonly shells: readonly Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId">[];
  readonly digests: readonly WorkstreamDigest[];
  readonly machineLabel: (id: EnvironmentId) => string;
  readonly isConnected: (id: EnvironmentId) => boolean;
  readonly linkedIds: ReadonlySet<EnvironmentId>;
}) {
  return input.workstream.threads
    .filter((t) => !t.scheduled)
    .slice(0, MAX_SNAPSHOT_MEMBERS)
    .map((t) => {
      const shell = input.shells.find(
        (s) => s.environmentId === t.environmentId && s.id === t.threadId,
      );
      return snapshotMember(t, {
        digest: input.digests.find((d) => threadKey(d) === threadKey(t)),
        projectId: shell?.projectId ?? null,
        machine: input.machineLabel(t.environmentId),
        reachable:
          (t.environmentId === input.machine || input.linkedIds.has(t.environmentId)) &&
          input.isConnected(t.environmentId) &&
          t.automaticEligible !== false,
      });
    });
}

/** Stable idempotency key scoped to workstream, machine, target, and text. */
export function workstreamPendingSendKey(input: {
  readonly workstreamName: string;
  readonly machine: EnvironmentId;
  readonly target: WorkstreamSendTarget;
  readonly text: string;
}): string {
  return JSON.stringify([input.workstreamName, input.machine, input.target, input.text]);
}

// Preserve the original request even if the user has edited the text or target since sending.
export function renameWorkstreamPendingSendKey(key: string, to: string): string {
  const parts: unknown = JSON.parse(key);
  if (!Array.isArray(parts)) return key;
  parts[0] = to;
  return JSON.stringify(parts);
}

/** Excludes threads that never participate in workstreams (matching web's `workstreamThread`). */
export function isExcludedWorkstreamShell(
  shell: EnvironmentThreadShell,
  hidden?: ReadonlySet<string>,
): boolean {
  const tags = shell.source.tags ?? [];
  return (
    !!workstreamLeadName(tags) ||
    !!shell.archivedAt ||
    !!shell.deletedAt ||
    (shell.lineage.parentThreadId !== null && shell.lineage.relationshipToParent !== "fork") ||
    !!shell.delegatedFrom ||
    !!shell.workflowRun ||
    shell.lineage.sideChat === true ||
    shell.handoff?.state === "departed" ||
    (hidden ? hidden.has(`${shell.environmentId}\u0000${shell.id}`) : false)
  );
}

/** Matches web Engine.tsx's per-thread digest/evidence invalidation signature. */
export function shellSyncSignature(shell: EnvironmentThreadShell): string {
  return `${shell.title}:${shell.latestUserAuthoredMessageAt ?? shell.latestUserMessageAt}:${shell.latestRun?.completedAt}:${shell.latestRun?.status}:${shell.source.pendingRuntimeRequest?.id}:${shell.source.pendingRuntimeRequest?.kind}:${shell.hasActionableProposedPlan}:${shell.settledAt}`;
}

// Match cheapModelStatus inputs, omitting probe timestamps and usage below the quota threshold.
export function providerSyncSignature(
  providers: readonly ServerProvider[],
  settings: ServerSettings | null,
) {
  return JSON.stringify([
    settings?.workstreamModelSelection,
    settings?.usagePriceOverrides,
    providers.map((p) => [
      p.instanceId,
      p.driver,
      p.displayName,
      p.enabled,
      p.installed,
      p.status,
      p.availability,
      p.supportsTextGeneration,
      p.modelsRetained,
      p.auth.status,
      p.auth.type,
      !!p.auth.endpoint,
      p.auth.subscriptionSharing,
      settings && resolveProjectProviderInstanceEnabled(settings, null, p.instanceId),
      settings?.providerModelPreferences?.[p.instanceId]?.hiddenModels,
      p.usageLimits?.needsUsageAccess,
      !!p.usageLimits?.unavailable,
      p.usageLimits?.windows.map((w) =>
        w.usedPercent >= 100 ? [w.id, w.resetsAt, w.modelIds, w.providerIds] : w.id,
      ),
      p.subProviders?.map((s) => [s.name, !!s.unavailableReason]),
      p.models.map((m) => [
        m.slug,
        m.name,
        m.subProvider,
        m.aliases,
        m.supportsTextGeneration,
        m.isCustom,
        m.isLegacy,
      ]),
    ]),
  ]);
}

/**
 * Serializes foreground sync passes while ensuring both forced and non-forced triggers that arrive
 * mid-sync always run another pass once the current pass completes, and callers await that pass.
 */
export function createWorkstreamSyncQueue(runOnce: (force: boolean) => Promise<void>) {
  let activePromise: Promise<void> | null = null;
  let pendingSync = false;
  let pendingForce = false;

  const trigger = (force = false): Promise<void> => {
    if (activePromise !== null) {
      if (force) pendingForce = true;
      else pendingSync = true;
      return activePromise;
    }
    const run = (async () => {
      try {
        await runOnce(force);
        while (pendingForce || pendingSync) {
          const nextForce = pendingForce;
          pendingForce = false;
          pendingSync = false;
          await runOnce(nextForce);
        }
      } finally {
        activePromise = null;
      }
    })();
    activePromise = run;
    return run;
  };

  return {
    trigger,
    isRunning: () => activePromise !== null,
  };
}

/**
 * Earliest strictly future foreground wakeup delay (ms) for scheduled brief rechecks or retry
 * backoffs; past/zero deadlines are skipped so unconsumed entries cannot spin a polling loop.
 */
export function nextWorkstreamWakeupDelayMs(
  briefRechecks: ReadonlyMap<string, { readonly remaining: number; readonly nextAt: number }>,
  retryAt: ReadonlyMap<string, number>,
  now: number,
): number | null {
  let earliest: number | null = null;
  for (const entry of briefRechecks.values()) {
    if (entry.remaining <= 0 || entry.nextAt <= now) continue;
    const due = entry.nextAt - now;
    if (earliest === null || due < earliest) earliest = due;
  }
  for (const deadline of retryAt.values()) {
    if (deadline <= now) continue;
    const due = deadline - now;
    if (earliest === null || due < earliest) earliest = due;
  }
  return earliest;
}

/** Builds the hierarchical Goals map from live shells, threads, goal lines, and suggestions. */
export function buildGoalMapData(input: {
  readonly shells: readonly EnvironmentThreadShell[];
  readonly threads: readonly WorkstreamThread[];
  readonly workstreams: readonly Workstream[];
  readonly ungrouped: readonly WorkstreamThread[];
  readonly goals: Readonly<Record<string, string | null | undefined>>;
  readonly briefs: Readonly<Record<string, WorkstreamBrief | null | undefined>>;
  readonly goalLines: ReadonlyMap<string, WorkstreamGoalLine>;
  readonly suggestions: readonly WorkstreamSuggestion[];
}) {
  const subagents = new Map<string, { thread: WorkstreamThread; native: boolean }[]>();
  const runningSubagents = new Set<string>();
  const unnamedRunning = new Map<string, number>();
  // A thread nobody has written in yet states no goal.
  const written = new Set<string>();
  for (const [index, shell] of input.shells.entries()) {
    const thread = input.threads[index];
    if (!thread || shell.archivedAt || shell.deletedAt) continue;
    if (shell.latestUserMessageAt) written.add(threadKey(thread));
    const named = (shell.pendingBackgroundTasks ?? []).flatMap((task) =>
      task.kind === "subagent" && task.childThreadId
        ? [threadKey({ environmentId: shell.environmentId, threadId: task.childThreadId })]
        : [],
    );
    for (const key of named) runningSubagents.add(key);
    const unnamed = (shell.runningSubagentCount ?? 0) - named.length;
    if (unnamed > 0) unnamedRunning.set(threadKey(thread), unnamed);
    const native =
      shell.lineage.relationshipToParent === "subagent" && !!shell.lineage.parentThreadId;
    const parent = native
      ? { environmentId: shell.environmentId, threadId: shell.lineage.parentThreadId! }
      : shell.delegatedFrom;
    if (!parent) continue;
    const parentKey = threadKey(parent);
    subagents.set(parentKey, [...(subagents.get(parentKey) ?? []), { thread, native }]);
  }
  const workstreamGoals = dictionary<string | null | undefined>();
  for (const w of input.workstreams) {
    workstreamGoals[w.name] = workstreamGoal(input.goals, input.briefs, w.name);
  }
  return goalMap({
    workstreams: input.workstreams,
    ungrouped: input.ungrouped.filter((t) => written.has(threadKey(t))),
    goalLines: new Map([...input.goalLines].map(([key, line]) => [key, line.goal])),
    workstreamGoals,
    subagents,
    runningSubagents,
    unnamedRunning,
    suggestions: input.suggestions,
  });
}

/** Open eligible threads that have a goal line, newest first, bounded for build planning. */
export function buildWorkstreamCandidates(input: {
  readonly threads: readonly WorkstreamThread[];
  readonly goalLines: ReadonlyMap<string, WorkstreamGoalLine>;
}): readonly WorkstreamThread[] {
  return input.threads
    .filter(
      (t) =>
        !t.excluded &&
        !t.scheduled &&
        !t.settledAt &&
        !t.snoozed &&
        t.automaticEligible !== false &&
        input.goalLines.has(threadKey(t)),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, WORKSTREAM_SUGGESTION_THREAD_LIMIT);
}

export function buildProjectKey(project: Pick<EnvironmentProject, "environmentId" | "id">): string {
  return `${project.environmentId}:${project.id}`;
}

/** Chooses the project where most gathered threads live, falling back to prior selection or first. */
export function resolveBuildProjectKey(input: {
  readonly available: readonly Pick<EnvironmentProject, "environmentId" | "id">[];
  readonly gatheredRefs: readonly { readonly environmentId: string; readonly threadId: string }[];
  readonly shells: readonly Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId">[];
  readonly previousKey?: string;
}): string {
  const counts = new Map<string, number>();
  for (const ref of input.gatheredRefs) {
    const shell = input.shells.find(
      (s) => s.environmentId === ref.environmentId && s.id === ref.threadId,
    );
    const home = input.available.find(
      (p) => p.environmentId === ref.environmentId && p.id === shell?.projectId,
    );
    if (!home) continue;
    const key = buildProjectKey(home);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let preferred: string | undefined;
  let preferredCount = 0;
  for (const [key, count] of counts.entries()) {
    if (count > preferredCount) {
      preferred = key;
      preferredCount = count;
    }
  }
  if (preferred) return preferred;
  if (input.previousKey && input.available.some((p) => buildProjectKey(p) === input.previousKey)) {
    return input.previousKey;
  }
  return input.available[0] ? buildProjectKey(input.available[0]) : "";
}

/** Model of the newest owner-started thread in `project`, or `project.defaultModelSelection`. */
export function resolveBuildModelSelection(input: {
  readonly project: Pick<
    EnvironmentProject,
    "environmentId" | "id" | "defaultModelSelection"
  > | null;
  readonly threads: readonly Pick<
    WorkstreamThread,
    "environmentId" | "threadId" | "excluded" | "scheduled" | "updatedAt"
  >[];
  readonly shells: readonly Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "projectId" | "modelSelection"
  >[];
}): ModelSelection | null {
  const project = input.project;
  if (!project) return null;
  const started = new Map<string, string>();
  for (const t of input.threads) {
    if (!t.excluded && !t.scheduled && t.environmentId === project.environmentId) {
      started.set(t.threadId, t.updatedAt);
    }
  }
  const matching = input.shells
    .filter(
      (s) =>
        s.environmentId === project.environmentId &&
        s.projectId === project.id &&
        started.has(s.id),
    )
    .sort((a, b) => started.get(b.id)!.localeCompare(started.get(a.id)!));
  return matching[0]?.modelSelection ?? project.defaultModelSelection ?? null;
}

/**
 * Validates that an in-flight Build plan request is still wanted for the same operable organizer
 * while Workstreams remains enabled (checked after async goal sync and after the model reply).
 */
export function canCommitBuildPlan(input: {
  readonly enabled: boolean;
  readonly expectedOrganizer: EnvironmentId;
  readonly liveOrganizer: EnvironmentId | null;
  readonly operableIds: readonly EnvironmentId[];
  readonly request: number;
  readonly newestRequest: number;
}): boolean {
  return (
    input.enabled &&
    input.request === input.newestRequest &&
    input.liveOrganizer === input.expectedOrganizer &&
    input.operableIds.includes(input.expectedOrganizer)
  );
}
