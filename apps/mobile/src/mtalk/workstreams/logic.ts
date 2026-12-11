import { snapshotMember } from "@t3tools/client-runtime/mtalk/workstreamModel";
import { threadKey, type Workstream } from "@t3tools/client-runtime/mtalk/workstreams";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type {
  EnvironmentId,
  ProjectId,
  WorkstreamDigest,
  WorkstreamSendReceipt,
  WorkstreamSendTarget,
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

/** Most common project among the workstream's non-scheduled threads on `machine`, or null if none. */
export function resolveWorkstreamMainProjectId(input: {
  readonly machine: EnvironmentId;
  readonly workstream: Pick<Workstream, "threads">;
  readonly shells: readonly Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId">[];
  readonly projects: readonly Pick<EnvironmentProject, "environmentId" | "id">[];
}): ProjectId | null {
  const counts = new Map<ProjectId, number>();
  for (const t of input.workstream.threads) {
    if (t.scheduled || t.environmentId !== input.machine) continue;
    const shell = input.shells.find(
      (s) => s.environmentId === t.environmentId && s.id === t.threadId,
    );
    if (!shell) continue;
    if (!input.projects.some((p) => p.environmentId === input.machine && p.id === shell.projectId))
      continue;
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
 * Earliest future foreground wakeup delay (ms) for scheduled brief rechecks or retry backoffs.
 * Deadlines at or before `now` are skipped because the just-completed pass already evaluated them.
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
