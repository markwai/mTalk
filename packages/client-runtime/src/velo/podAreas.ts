import type {
  EnvironmentId,
  PodArea,
  PodOrganizerStatus,
  PodSortOrder,
  ProjectIconColor,
  ProjectIconOverride,
  ThreadGroup,
} from "@t3tools/contracts";
import { filterThreadsForPodsView, podThreadKey } from "@t3tools/shared/velo/pods";

import type { EnvironmentProject, EnvironmentThreadShell } from "../state/models.ts";
import { isPodThreadAttention, isPodThreadWorking, summarizePodHeading } from "./pods.ts";

export interface PodAreaPodSummary<T extends EnvironmentThreadShell = EnvironmentThreadShell> {
  readonly group: ThreadGroup;
  readonly members: ReadonlyArray<T>;
  readonly orchestrator: T | null;
  readonly attentionCount: number;
  readonly allWorking: boolean;
  readonly sortTimestampMs: number;
}

export interface PodAreaView<T extends EnvironmentThreadShell = EnvironmentThreadShell> {
  readonly id: string;
  readonly name: string;
  readonly icon?: ProjectIconOverride;
  readonly pods: ReadonlyArray<PodAreaPodSummary<T>>;
  readonly strayThreads: ReadonlyArray<T>;
  readonly allThreads: ReadonlyArray<T>;
  readonly totalThreadCount: number;
  readonly attentionCount: number;
  readonly allWorking: boolean;
  readonly sortTimestampMs: number;
  readonly isFallback: boolean;
}

const FALLBACK_COLORS: ReadonlyArray<ProjectIconColor> = [
  "blue",
  "purple",
  "emerald",
  "orange",
  "teal",
  "pink",
  "indigo",
  "amber",
];

function threadSortTimestampMs(thread: EnvironmentThreadShell): number {
  const raw = thread.latestRun?.completedAt ?? thread.updatedAt ?? thread.createdAt;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareByPodSortOrder(
  a: {
    readonly attentionCount: number;
    readonly sortTimestampMs: number;
    readonly name: string;
  },
  b: {
    readonly attentionCount: number;
    readonly sortTimestampMs: number;
    readonly name: string;
  },
  sortOrder: PodSortOrder,
): number {
  if (sortOrder === "unread_first") {
    const aHas = a.attentionCount > 0 ? 1 : 0;
    const bHas = b.attentionCount > 0 ? 1 : 0;
    if (aHas !== bHas) return bHas - aHas;
  }
  if (a.sortTimestampMs !== b.sortTimestampMs) return b.sortTimestampMs - a.sortTimestampMs;
  if (a.attentionCount !== b.attentionCount) return b.attentionCount - a.attentionCount;
  return a.name.localeCompare(b.name);
}

function projectAreaLabel(
  project: EnvironmentProject | undefined,
  otherLabel: string,
): { readonly key: string; readonly name: string } {
  if (!project || project.isScratch) {
    return { key: "__other__", name: otherLabel };
  }
  const title = project.title.trim();
  if (title) {
    return { key: title.toLowerCase(), name: title };
  }
  const repoName = project.repositoryIdentity?.name?.trim();
  if (repoName) {
    return { key: repoName.toLowerCase(), name: repoName };
  }
  return { key: "__other__", name: otherLabel };
}

function fallbackIconForName(name: string, index: number): ProjectIconOverride {
  const color = FALLBACK_COLORS[index % FALLBACK_COLORS.length] ?? "blue";
  const lower = name.toLowerCase();
  const iconName =
    lower === "other"
      ? "layers"
      : lower.includes("velo") || lower.includes("mtalk")
        ? "rocket"
        : "folder-git-2";
  return { kind: "lucide", name: iconName, color };
}

/**
 * Picks the authoritative macro Areas snapshot from connected organizer statuses.
 */
export function resolvePodAreasFromStatuses(
  statuses: ReadonlyMap<EnvironmentId, PodOrganizerStatus>,
  organizerId: EnvironmentId | null,
): ReadonlyArray<PodArea> {
  if (organizerId) {
    const chosen = statuses.get(organizerId)?.areas;
    if (chosen && chosen.length > 0) return chosen;
  }
  for (const status of statuses.values()) {
    if (status.areas && status.areas.length > 0) return status.areas;
  }
  return [];
}

/**
 * Projects active threads and Pods into macro Areas (Zoom 1), guaranteeing every visible active
 * Pod and ungrouped thread lands in an Area via deterministic project/repo fallback when the
 * organizer has not yet clustered it.
 */
export function buildPodAreaViews<T extends EnvironmentThreadShell>(input: {
  readonly areas: ReadonlyArray<PodArea>;
  readonly threads: ReadonlyArray<T>;
  readonly orchestratorsByGroupId: ReadonlyMap<string, T>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly sortOrder: PodSortOrder;
  readonly otherLabel?: string;
}): ReadonlyArray<PodAreaView<T>> {
  const otherLabel = input.otherLabel ?? "Other";
  const projectByKey = new Map<string, EnvironmentProject>();
  for (const project of input.projects) {
    projectByKey.set(`${project.environmentId}:${project.id}`, project);
  }

  const podMembersById = new Map<string, { group: ThreadGroup; members: T[] }>();
  const ungroupedByKey = new Map<string, T>();
  const visibleThreads = filterThreadsForPodsView(input.threads, true);

  for (const thread of visibleThreads) {
    if (thread.archivedAt !== null) continue;
    if (thread.group) {
      const existing = podMembersById.get(thread.group.id);
      if (existing) {
        existing.members.push(thread);
      } else {
        podMembersById.set(thread.group.id, { group: thread.group, members: [thread] });
      }
    } else {
      ungroupedByKey.set(
        podThreadKey({ environmentId: thread.environmentId, threadId: thread.id }),
        thread,
      );
    }
  }

  const podSummaryById = new Map<string, PodAreaPodSummary<T>>();
  for (const [groupId, entry] of podMembersById) {
    const orchestrator = input.orchestratorsByGroupId.get(groupId) ?? null;
    const summary = summarizePodHeading(entry.members, orchestrator);
    let sortTimestampMs = orchestrator ? threadSortTimestampMs(orchestrator) : 0;
    for (const member of entry.members) {
      const ts = threadSortTimestampMs(member);
      if (ts > sortTimestampMs) sortTimestampMs = ts;
    }
    podSummaryById.set(groupId, {
      group: entry.group,
      members: entry.members
        .slice()
        .sort((a, b) => threadSortTimestampMs(b) - threadSortTimestampMs(a)),
      orchestrator,
      attentionCount: summary.attentionCount,
      allWorking: summary.allWorking,
      sortTimestampMs,
    });
  }

  interface MutableAreaBucket {
    readonly id: string;
    readonly name: string;
    readonly icon?: ProjectIconOverride;
    readonly pods: PodAreaPodSummary<T>[];
    readonly strayThreads: T[];
    readonly isFallback: boolean;
  }

  const buckets: MutableAreaBucket[] = [];
  const bucketByLowerName = new Map<string, MutableAreaBucket>();
  const claimedGroupIds = new Set<string>();
  const claimedThreadKeys = new Set<string>();

  for (const area of input.areas) {
    const pods: PodAreaPodSummary<T>[] = [];
    const strayThreads: T[] = [];
    for (const groupId of area.groupIds) {
      if (claimedGroupIds.has(groupId)) continue;
      const summary = podSummaryById.get(groupId);
      if (!summary) continue;
      claimedGroupIds.add(groupId);
      pods.push(summary);
    }
    for (const threadKey of area.threadKeys) {
      if (claimedThreadKeys.has(threadKey)) continue;
      const thread = ungroupedByKey.get(threadKey);
      if (!thread) continue;
      claimedThreadKeys.add(threadKey);
      strayThreads.push(thread);
    }
    if (pods.length === 0 && strayThreads.length === 0) continue;
    const bucket: MutableAreaBucket = {
      id: area.id,
      name: area.name,
      ...(area.icon ? { icon: area.icon } : {}),
      pods,
      strayThreads,
      isFallback: false,
    };
    buckets.push(bucket);
    bucketByLowerName.set(area.name.trim().toLowerCase(), bucket);
  }

  let fallbackIndex = buckets.length;
  const fallbackByKey = new Map<string, MutableAreaBucket>();

  const ensureFallbackBucket = (label: { readonly key: string; readonly name: string }) => {
    const existingNamed = bucketByLowerName.get(label.name.trim().toLowerCase());
    if (existingNamed) return existingNamed;
    let bucket = fallbackByKey.get(label.key);
    if (!bucket) {
      bucket = {
        id: `fallback:${label.key}`,
        name: label.name,
        icon: fallbackIconForName(label.name, fallbackIndex++),
        pods: [],
        strayThreads: [],
        isFallback: true,
      };
      fallbackByKey.set(label.key, bucket);
      buckets.push(bucket);
      bucketByLowerName.set(label.name.trim().toLowerCase(), bucket);
    }
    return bucket;
  };

  for (const [groupId, summary] of podSummaryById) {
    if (claimedGroupIds.has(groupId)) continue;
    const representative = summary.members[0];
    const project = representative
      ? projectByKey.get(`${representative.environmentId}:${representative.projectId}`)
      : undefined;
    ensureFallbackBucket(projectAreaLabel(project, otherLabel)).pods.push(summary);
  }

  for (const [threadKey, thread] of ungroupedByKey) {
    if (claimedThreadKeys.has(threadKey)) continue;
    const project = projectByKey.get(`${thread.environmentId}:${thread.projectId}`);
    ensureFallbackBucket(projectAreaLabel(project, otherLabel)).strayThreads.push(thread);
  }

  const views: PodAreaView<T>[] = buckets.map((bucket) => {
    const sortedPods = bucket.pods.slice().sort((a, b) =>
      compareByPodSortOrder(
        {
          attentionCount: a.attentionCount,
          sortTimestampMs: a.sortTimestampMs,
          name: a.group.name,
        },
        {
          attentionCount: b.attentionCount,
          sortTimestampMs: b.sortTimestampMs,
          name: b.group.name,
        },
        input.sortOrder,
      ),
    );
    const sortedStrays = bucket.strayThreads.slice().sort((a, b) => {
      if (input.sortOrder === "unread_first") {
        const aAttn = isPodThreadAttention(a) ? 1 : 0;
        const bAttn = isPodThreadAttention(b) ? 1 : 0;
        if (aAttn !== bAttn) return bAttn - aAttn;
      }
      return threadSortTimestampMs(b) - threadSortTimestampMs(a);
    });

    const allThreads: T[] = [];
    let attentionCount = 0;
    let sortTimestampMs = 0;
    let workingThreadCount = 0;
    let totalMemberCount = 0;

    for (const pod of sortedPods) {
      attentionCount += pod.attentionCount;
      if (pod.sortTimestampMs > sortTimestampMs) sortTimestampMs = pod.sortTimestampMs;
      for (const member of pod.members) {
        allThreads.push(member);
        totalMemberCount += 1;
        if (isPodThreadWorking(member)) workingThreadCount += 1;
      }
    }
    for (const stray of sortedStrays) {
      allThreads.push(stray);
      totalMemberCount += 1;
      if (isPodThreadAttention(stray)) attentionCount += 1;
      if (isPodThreadWorking(stray)) workingThreadCount += 1;
      const ts = threadSortTimestampMs(stray);
      if (ts > sortTimestampMs) sortTimestampMs = ts;
    }

    const allWorking =
      attentionCount === 0 && totalMemberCount > 0 && workingThreadCount === totalMemberCount;

    return {
      id: bucket.id,
      name: bucket.name,
      ...(bucket.icon ? { icon: bucket.icon } : {}),
      pods: sortedPods,
      strayThreads: sortedStrays,
      allThreads,
      totalThreadCount: allThreads.length,
      attentionCount,
      allWorking,
      sortTimestampMs,
      isFallback: bucket.isFallback,
    };
  });

  return views.slice().sort((a, b) => compareByPodSortOrder(a, b, input.sortOrder));
}
