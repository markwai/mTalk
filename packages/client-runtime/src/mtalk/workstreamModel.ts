import * as DateTime from "effect/DateTime";
import { workstreamLeadName } from "@t3tools/shared/mtalk/workstreamChat";
import type {
  ProjectId,
  PullRequestSummary,
  ThreadPullRequestLink,
  WorkstreamBrief,
  WorkstreamDigest,
  WorkstreamEvidence,
  WorkstreamSnapshot,
  WorkstreamThread,
} from "@t3tools/contracts";
import type { EnvironmentProject, EnvironmentThreadShell } from "../state/shell.ts";
import { comparePullRequestSummaries } from "../state/pullRequests.ts";
import { isThreadWorking } from "../state/threadInbox.ts";
import { effectiveSnoozed } from "../state/threadSettled.ts";
import { prWaitDetails, threadKey, type Workstream } from "./workstreams.ts";

export function dictionary<T>(
  ...sources: readonly Readonly<Record<string, T>>[]
): Record<string, T> {
  return Object.assign(Object.create(null), ...sources);
}

/** Prefer the durable stored goal over a narrower brief goal. */
export function workstreamGoal(
  goals: Readonly<Record<string, string | null | undefined>>,
  briefs: Readonly<Record<string, Pick<WorkstreamBrief, "goal"> | null | undefined>>,
  name: string,
): string | null {
  return goals[name] ?? briefs[name]?.goal ?? null;
}

export function overlayWorkstreamPr(
  link: ThreadPullRequestLink,
  summary: PullRequestSummary | null,
): ThreadPullRequestLink {
  if (
    !summary ||
    (link.snapshot &&
      comparePullRequestSummaries(
        {
          state: link.snapshot.state,
          updatedAt: link.snapshot.updatedAt ?? "1970-01-01T00:00:00Z",
          observedAt: Date.parse(link.snapshot.syncedAt),
        },
        summary,
      ) < 0)
  )
    return link;
  return {
    ...link,
    snapshot: {
      ...link.snapshot,
      ...summary,
      isDraft: summary.isDraft ?? link.snapshot?.isDraft ?? false,
      syncedAt: DateTime.formatIso(
        DateTime.makeUnsafe(summary.observedAt ?? Date.parse(summary.updatedAt)),
      ),
    },
  };
}

export function workstreamThread(
  t: EnvironmentThreadShell,
  projects: readonly EnvironmentProject[],
  evidence: readonly WorkstreamEvidence[],
  digests: readonly WorkstreamDigest[],
  now: number,
  hidden: ReadonlySet<string>,
  shells: readonly EnvironmentThreadShell[],
): WorkstreamThread {
  const ref = { environmentId: t.environmentId, threadId: t.id };
  const e = evidence.find((e) => threadKey(e) === threadKey(ref));
  const movedFrom = shells.find(
    (source) =>
      source.handoff?.state === "departed" &&
      source.handoff.environmentId === t.environmentId &&
      source.handoff.threadId === t.id,
  );
  let launch = movedFrom
    ? { environmentId: movedFrom.environmentId, threadId: movedFrom.id }
    : e?.launchedBy;
  const visited = new Set<string>();
  while (launch && !visited.has(threadKey(launch))) {
    visited.add(threadKey(launch));
    const sender = shells.find(
      (s) => s.environmentId === launch?.environmentId && s.id === launch.threadId,
    );
    if (
      !sender?.lineage.parentThreadId ||
      (sender.lineage.relationshipToParent !== "subagent" && !sender.lineage.sideChat)
    )
      break;
    launch = { environmentId: sender.environmentId, threadId: sender.lineage.parentThreadId };
  }
  const d = digests.find((d) => threadKey(d) === threadKey(ref));
  const project = projects.find((p) => p.environmentId === t.environmentId && p.id === t.projectId);
  const waiting =
    t.source.pendingRuntimeRequest?.kind === "auth_refresh" ||
    t.hasPendingUserInput ||
    t.hasPendingApprovals ||
    t.hasActionableProposedPlan ||
    !!t.pendingSubagentRequest ||
    !!t.pendingGuestMessageCount;
  const working = isThreadWorking(t);
  return {
    ...ref,
    title: t.title,
    project: project?.title ?? "",
    repository: project?.repositoryIdentity?.canonicalKey ?? "",
    defaultBranch: e?.defaultBranch ?? null,
    branch: t.branch,
    worktreePath: t.worktreePath,
    tags: t.source.tags ?? [],
    personal: project?.isScratch === true,
    excluded:
      !!workstreamLeadName(t.source.tags ?? []) ||
      !!t.archivedAt ||
      !!t.deletedAt ||
      (t.lineage.parentThreadId !== null && t.lineage.relationshipToParent !== "fork") ||
      !!t.delegatedFrom ||
      !!t.workflowRun ||
      t.lineage.sideChat === true ||
      t.handoff?.state === "departed" ||
      hidden.has(`${t.environmentId}\u0000${t.id}`),
    movedAway:
      t.handoff?.state === "departed" &&
      !t.archivedAt &&
      !t.deletedAt &&
      !hidden.has(`${t.environmentId}\u0000${t.id}`),
    scheduled: e?.scheduled ?? false,
    settledAt: t.settledAt,
    updatedAt: t.updatedAt,
    snoozed: effectiveSnoozed(t, { now: DateTime.formatIso(DateTime.makeUnsafe(now)) }),
    waiting,
    reply:
      !t.settledAt &&
      !working &&
      !!t.latestRun?.completedAt &&
      Date.parse(t.latestRun.completedAt) > Date.parse(t.lastVisitedAt ?? t.createdAt),
    working,
    failed:
      t.runtime?.lastError != null ||
      t.latestRun?.status === "failed" ||
      t.source.lastErrorClass === "usage_limit" ||
      t.source.providerRecoveryKind === "provider_overload",
    interrupted: t.latestRun?.status === "interrupted",
    ...(t.source.pendingRuntimeRequest
      ? { pendingRequestId: t.source.pendingRuntimeRequest.id }
      : {}),
    plan: t.hasActionableProposedPlan || t.interactionMode === "plan",
    pullRequests: t.pullRequests,
    ...(launch ? { launchedBy: launch } : {}),
    ...(e?.stepHint ? { stepHint: e.stepHint } : {}),
    messageCount: d?.messageCount ?? (t.latestUserMessageAt ? 1 : 0),
    latestMessageId: d?.latestMessageId ?? "",
    finished: !!e && !!d && d.finished,
  };
}

/** A workstream's open pull requests as its snapshot lists them, one per lane. */
export function snapshotPrs(lanes: Workstream["lanes"]): NonNullable<WorkstreamSnapshot["prs"]> {
  return lanes
    .filter(
      (l, index) => l.pr?.snapshot && lanes.findIndex((other) => other.key === l.key) === index,
    )
    .flatMap((l) =>
      l.pr
        ? [
            {
              number: l.pr.number,
              title: l.title.slice(0, 120),
              status: l.phase?.kind ?? l.tone,
              ...prWaitDetails(l.phase),
            },
          ]
        : [],
    )
    .slice(0, 40);
}

/** A member as the machine that routes and starts workstream threads reads it. */
export function snapshotMember(
  t: WorkstreamThread,
  context: {
    digest: WorkstreamDigest | undefined;
    projectId: ProjectId | null;
    machine: string;
    reachable: boolean;
  },
): WorkstreamSnapshot["members"][number] {
  return {
    environmentId: t.environmentId,
    threadId: t.threadId,
    title: t.title,
    projectId: context.projectId,
    machine: context.machine,
    updatedAt: t.updatedAt,
    reply: t.reply,
    branch: t.branch,
    prs: t.pullRequests.map((p) => p.number),
    state: t.settledAt
      ? "settled"
      : t.snoozed
        ? "snoozed"
        : t.waiting
          ? "awaiting approval or question"
          : t.failed
            ? "failed"
            : t.working
              ? "working"
              : "idle",
    lastUser: context.digest?.lastUser ?? "",
    lastAssistant: context.digest?.lastAssistant ?? "",
    reachable: context.reachable,
  };
}
