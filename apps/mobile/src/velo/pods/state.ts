import { createPodCommands } from "@t3tools/client-runtime/velo/podRpc";
import { resolvePodAreasFromStatuses } from "@t3tools/client-runtime/velo/podAreas";
import { choosePodOrganizer } from "@t3tools/client-runtime/velo/pods";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { visibleThreadPullRequests } from "@t3tools/client-runtime/thread-pull-requests";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_POD_SORT_ORDER,
  type EnvironmentId,
  type PodArea,
  type PodCandidateThread,
  type PodOrganizerStatus,
  type PodSortOrder,
  type PodThreadDigest,
  type PodThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import {
  isPodOrchestratorThread,
  POD_SETTLED_WINDOW_MS,
  podThreadKey,
} from "@t3tools/shared/velo/pods";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { environmentSession, sessionHasScope } from "../../state/session";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";

export const podCommands = createPodCommands(connectionAtomRuntime);

export const podsEnabledAtom = Atom.make((get) => {
  const result = get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(result)) return true;
  return result.value.workstreamsEnabled !== false;
});

export const podSortOrderAtom = Atom.make<PodSortOrder>((get) => {
  const result = get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(result)) return DEFAULT_POD_SORT_ORDER;
  return result.value.podSortOrder ?? DEFAULT_POD_SORT_ORDER;
});

export type MobileChatsView = "areas" | "pods" | "threads";

export const mobileChatsViewAtom = Atom.make<MobileChatsView>("threads");

export const mobilePodStatusesAtom = Atom.make<ReadonlyMap<EnvironmentId, PodOrganizerStatus>>(
  new Map(),
);
export const mobilePodAreasAtom = Atom.make<ReadonlyArray<PodArea>>([]);
export const mobileCollapsedAreaIdsAtom = Atom.make<ReadonlyArray<string>>([]);
export const mobilePodsOrganizingAtom = Atom.make(false);

export function toggleMobileCollapsedAreaId(areaId: string): void {
  const current = appAtomRegistry.get(mobileCollapsedAreaIdsAtom);
  const next = current.includes(areaId)
    ? current.filter((id) => id !== areaId)
    : [...current, areaId];
  appAtomRegistry.set(mobileCollapsedAreaIdsAtom, next);
}

export const connectedPodEnvironmentIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>((get) => {
  const presentations = get(environmentPresentations.presentationsAtom);
  return [...presentations.entries()]
    .filter(([, p]) => p.connection.phase === "connected")
    .map(([id]) => id);
});

export const operablePodEnvironmentIdsAtom = Atom.make<ReadonlySet<EnvironmentId>>((get) => {
  const connected = get(connectedPodEnvironmentIdsAtom);
  const operable = new Set<EnvironmentId>();
  for (const id of connected) {
    const session = get(environmentSession.sessionStateAtom(id));
    if (sessionHasScope(session, AuthOrchestrationOperateScope)) {
      operable.add(id);
    }
  }
  return operable;
});

export const mobilePodOrganizerAtom = Atom.make<EnvironmentId | null>((get) => {
  const connected = get(connectedPodEnvironmentIdsAtom);
  const operable = get(operablePodEnvironmentIdsAtom);
  const statuses = get(mobilePodStatusesAtom);
  const online = [...statuses]
    .filter(([id]) => connected.includes(id))
    .map(([id, status]) => ({ id, status }));
  return choosePodOrganizer(online, operable)?.id ?? null;
});

export function readConnectedPodEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return appAtomRegistry.get(connectedPodEnvironmentIdsAtom);
}

export function readOperablePodEnvironmentIds(): ReadonlySet<EnvironmentId> {
  return appAtomRegistry.get(operablePodEnvironmentIdsAtom);
}

export function resolveMobilePodOrganizer(): EnvironmentId | null {
  return appAtomRegistry.get(mobilePodOrganizerAtom);
}

export async function refreshMobilePodStatuses(): Promise<
  ReadonlyMap<EnvironmentId, PodOrganizerStatus>
> {
  const connected = readConnectedPodEnvironmentIds();
  const next = new Map<EnvironmentId, PodOrganizerStatus>();
  await Promise.all(
    connected.map(async (environmentId) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        podCommands.status,
        { environmentId, input: {} },
        { reportFailure: false },
      );
      if (result._tag === "Success") next.set(environmentId, result.value);
    }),
  );
  appAtomRegistry.set(mobilePodStatusesAtom, next);
  const areas = resolvePodAreasFromStatuses(next, resolveMobilePodOrganizer());
  if (areas.length > 0) {
    appAtomRegistry.set(mobilePodAreasAtom, areas);
  }
  return next;
}

export async function recordMobilePodOptOut(
  threads: readonly PodThreadRef[],
  optedOut: boolean,
): Promise<void> {
  if (threads.length === 0) return;
  const targets = [...readOperablePodEnvironmentIds()];
  if (targets.length === 0) return;
  await Promise.all(
    targets.map((environmentId) =>
      runAtomCommand(
        appAtomRegistry,
        podCommands.recordOptOut,
        { environmentId, input: { threads: [...threads], optedOut } },
        { reportFailure: false },
      ),
    ),
  );
}

function isOutsideSettledWindow(settledAt: string | null | undefined, nowMs: number): boolean {
  if (!settledAt) return false;
  const settledMs = Date.parse(settledAt);
  return !Number.isFinite(settledMs) || nowMs - settledMs > POD_SETTLED_WINDOW_MS;
}

export async function triggerMobilePodAutoGroup(): Promise<{
  readonly placedCount: number;
  readonly areasCount: number;
  readonly ran: boolean;
  readonly error?: "no-organizer" | "failed";
}> {
  if (appAtomRegistry.get(mobilePodsOrganizingAtom)) {
    return {
      placedCount: 0,
      areasCount: appAtomRegistry.get(mobilePodAreasAtom).length,
      ran: false,
    };
  }
  appAtomRegistry.set(mobilePodsOrganizingAtom, true);
  try {
    const nowMs = Date.now();
    const statuses = await refreshMobilePodStatuses();
    const connected = readConnectedPodEnvironmentIds();
    const operable = readOperablePodEnvironmentIds();
    const organizerId = resolveMobilePodOrganizer();
    if (!organizerId) {
      return {
        placedCount: 0,
        areasCount: appAtomRegistry.get(mobilePodAreasAtom).length,
        ran: false,
        error: "no-organizer",
      };
    }

    const threads = appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
    const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
    const projectByKey = new Map(projects.map((p) => [`${p.environmentId}:${p.id}`, p]));

    const ungroupedByEnv = new Map<EnvironmentId, ThreadId[]>();
    const recentUngrouped = threads
      .filter(
        (t) =>
          connected.includes(t.environmentId) &&
          operable.has(t.environmentId) &&
          t.archivedAt === null &&
          t.group == null &&
          t.lineage.relationshipToParent !== "subagent" &&
          !t.lineage.sideChat &&
          t.delegatedFrom == null &&
          t.workflowRun == null &&
          !isPodOrchestratorThread(t) &&
          !isOutsideSettledWindow(t.settledAt, nowMs),
      )
      .slice()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    for (const t of recentUngrouped) {
      const list = ungroupedByEnv.get(t.environmentId) ?? [];
      if (list.length < 300) {
        list.push(t.id);
        ungroupedByEnv.set(t.environmentId, list);
      }
    }

    const digests: PodThreadDigest[] = [];
    for (const [environmentId, threadIds] of ungroupedByEnv) {
      if (threadIds.length === 0) continue;
      const res = await runAtomCommand(
        appAtomRegistry,
        podCommands.digest,
        { environmentId, input: { threadIds } },
        { reportFailure: false },
      );
      if (res._tag === "Success") digests.push(...res.value);
    }
    const digestByKey = new Map(digests.map((d) => [podThreadKey(d), d]));
    const accounts = [...new Set([...statuses.values()].flatMap((s) => s.accounts))];

    const candidates: PodCandidateThread[] = threads
      .filter((t) => connected.includes(t.environmentId) && t.archivedAt === null)
      .map((t) => {
        const project = projectByKey.get(`${t.environmentId}:${t.projectId}`);
        const d = digestByKey.get(`${t.environmentId}:${t.id}`);
        const excluded =
          t.lineage.relationshipToParent === "subagent" ||
          Boolean(t.lineage.sideChat) ||
          t.delegatedFrom != null ||
          t.workflowRun != null ||
          (t.group == null && !operable.has(t.environmentId));
        return {
          environmentId: t.environmentId,
          threadId: t.id,
          title: t.title,
          project: project && !project.isScratch ? project.title : "",
          repository: project?.repositoryIdentity?.canonicalKey ?? "",
          defaultBranch: null,
          branch: t.branch ?? null,
          worktreePath: t.worktreePath ?? null,
          group: t.group ?? null,
          excluded,
          scheduled: d?.scheduled ?? false,
          isOrchestrator: isPodOrchestratorThread(t),
          settledAt: t.settledAt ?? null,
          updatedAt: t.updatedAt,
          pullRequests: [...visibleThreadPullRequests(t.pullRequests)],
          messageCount: d?.messageCount ?? (t.latestRun ? 2 : 0),
          finished: d?.finished ?? t.latestRun?.status === "completed",
        };
      });

    const result = await runAtomCommand(
      appAtomRegistry,
      podCommands.organize,
      {
        environmentId: organizerId,
        input: { threads: candidates, accounts, digests, force: true },
      },
      { reportFailure: false },
    );
    if (result._tag !== "Success") {
      return {
        placedCount: 0,
        areasCount: appAtomRegistry.get(mobilePodAreasAtom).length,
        ran: false,
        error: "failed",
      };
    }

    let placedCount = 0;
    await Promise.all(
      result.value.placements.map(async (placement) => {
        if (!operable.has(placement.environmentId)) return;
        const applied = await runAtomCommand(
          appAtomRegistry,
          threadEnvironment.setGroup,
          {
            environmentId: placement.environmentId,
            input: {
              threadId: placement.threadId,
              group: placement.group,
              expectedGroup: placement.expectedGroup ?? null,
            },
          },
          { reportFailure: false },
        );
        if (applied._tag === "Success") placedCount += 1;
      }),
    );
    const nextAreas = result.value.areas ?? appAtomRegistry.get(mobilePodAreasAtom);
    if (result.value.areas) {
      appAtomRegistry.set(mobilePodAreasAtom, result.value.areas);
    }
    return {
      placedCount,
      areasCount: nextAreas.length,
      ran: result.value.ran,
    };
  } finally {
    appAtomRegistry.set(mobilePodsOrganizingAtom, false);
  }
}
