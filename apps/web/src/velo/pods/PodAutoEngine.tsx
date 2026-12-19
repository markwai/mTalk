import { useAtomValue } from "@effect/atom-react";
import { visibleThreadPullRequests } from "@t3tools/client-runtime/thread-pull-requests";
import { resolvePodAreasFromStatuses } from "@t3tools/client-runtime/velo/podAreas";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type PodCandidateThread,
  type PodOrganizerStatus,
  type PodOrganizeInput,
  type PodOrganizeResult,
  type PodThreadDigest,
  type PodThreadRef,
  type ThreadGroup,
  type ThreadId,
} from "@t3tools/contracts";
import {
  isPodOrchestratorThread,
  POD_SETTLED_WINDOW_MS,
  podPrKey,
  podThreadKey,
} from "@t3tools/shared/velo/pods";
import { useEffect, useRef, type RefObject } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { readProjects, readThreadShells } from "../../state/entities";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import {
  podCommands,
  resolvePodOrganizerFromStore,
  usePodsStore,
  type PodOrganizeFeedback,
} from "./state";

const AUTO_DEBOUNCE_MS = 2 * 60_000;
const STATUS_REFRESH_MS = 5 * 60_000;

function isExcludedThread(thread: ReturnType<typeof readThreadShells>[number]): boolean {
  if (thread.archivedAt !== null) return true;
  if (thread.lineage.relationshipToParent === "subagent") return true;
  if (thread.lineage.sideChat) return true;
  if (thread.delegatedFrom != null) return true;
  if (thread.workflowRun != null) return true;
  return false;
}

function isOutsideSettledWindow(settledAt: string | null | undefined, nowMs: number): boolean {
  if (!settledAt) return false;
  const settledMs = Date.parse(settledAt);
  return !Number.isFinite(settledMs) || nowMs - settledMs > POD_SETTLED_WINDOW_MS;
}

type CommandResult<A> =
  | { readonly _tag: "Success"; readonly value: A }
  | { readonly _tag: "Failure" | "Cancelled" | "Unavailable" | "Denied" };

async function executePodOrganizePass(input: {
  readonly enabled: boolean;
  readonly force: boolean;
  readonly connectedIds: ReadonlyArray<EnvironmentId>;
  readonly operableIds: ReadonlySet<EnvironmentId>;
  readonly inFlightRef: RefObject<boolean>;
  readonly readDigest: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly threadIds: ReadonlyArray<ThreadId> };
  }) => Promise<CommandResult<ReadonlyArray<PodThreadDigest>>>;
  readonly runOrganize: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: PodOrganizeInput;
  }) => Promise<CommandResult<PodOrganizeResult>>;
  readonly setGroup: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly threadId: ThreadId;
      readonly group: ThreadGroup | null;
      readonly expectedGroup?: ThreadGroup | null;
    };
  }) => Promise<CommandResult<unknown>>;
}): Promise<PodOrganizeFeedback | null> {
  if (!input.enabled || input.inFlightRef.current) return null;
  const { statuses, organizerId } = usePodsStore.getState();
  if (!organizerId) return null;

  input.inFlightRef.current = true;
  usePodsStore.setState({ organizing: true });
  try {
    const nowMs = Date.now();
    const currentThreads = readThreadShells();
    const projects = readProjects();
    const projectByKey = new Map(projects.map((p) => [`${p.environmentId}:${p.id}`, p]));

    // Only fetch digests for operable, recent ungrouped threads (newest first).
    const ungroupedByEnv = new Map<EnvironmentId, ThreadId[]>();
    const recentUngrouped = currentThreads
      .filter(
        (t) =>
          input.connectedIds.includes(t.environmentId) &&
          input.operableIds.has(t.environmentId) &&
          t.group == null &&
          !isExcludedThread(t) &&
          !isPodOrchestratorThread(t) &&
          !isOutsideSettledWindow(t.settledAt, nowMs),
      )
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    for (const t of recentUngrouped) {
      const list = ungroupedByEnv.get(t.environmentId) ?? [];
      if (list.length < 300) {
        list.push(t.id);
        ungroupedByEnv.set(t.environmentId, list);
      }
    }

    const digests: PodThreadDigest[] = [];
    for (const [envId, threadIds] of ungroupedByEnv) {
      if (threadIds.length === 0) continue;
      const res = await input.readDigest({ environmentId: envId, input: { threadIds } });
      if (res._tag === "Success") digests.push(...res.value);
    }
    const digestByKey = new Map(digests.map((d) => [podThreadKey(d), d]));

    const accounts = [...new Set([...statuses.values()].flatMap((s) => s.accounts))];

    const candidates: PodCandidateThread[] = currentThreads
      .filter((t) => input.connectedIds.includes(t.environmentId) && t.archivedAt === null)
      .map((t) => {
        const project = projectByKey.get(`${t.environmentId}:${t.projectId}`);
        const d = digestByKey.get(`${t.environmentId}:${t.id}`);
        // Keep grouped threads from non-operable machines as read-only anchors, but never propose
        // placements for ungrouped threads on machines this client cannot operate.
        const excluded =
          isExcludedThread(t) || (t.group == null && !input.operableIds.has(t.environmentId));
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

    const result = await input.runOrganize({
      environmentId: organizerId,
      input: {
        threads: candidates,
        accounts,
        digests,
        ...(input.force ? { force: true } : {}),
      },
    });

    if (result._tag !== "Success") {
      const feedback: PodOrganizeFeedback = {
        placedCount: 0,
        areasCount: usePodsStore.getState().areas.length,
        ran: false,
        at: Date.now(),
        error: true,
      };
      usePodsStore.setState({ lastFeedback: feedback });
      return feedback;
    }

    let placedCount = 0;
    await Promise.all(
      result.value.placements.map(async (placement) => {
        if (!input.operableIds.has(placement.environmentId)) return;
        const applied = await input.setGroup({
          environmentId: placement.environmentId,
          input: {
            threadId: placement.threadId,
            group: placement.group,
            expectedGroup: placement.expectedGroup ?? null,
          },
        });
        if (applied._tag === "Success") placedCount += 1;
      }),
    );

    const nextAreas = result.value.areas ?? usePodsStore.getState().areas;
    const feedback: PodOrganizeFeedback = {
      placedCount,
      areasCount: nextAreas.length,
      ran: result.value.ran,
      at: Date.now(),
    };
    usePodsStore.setState({ lastFeedback: feedback, areas: nextAreas });
    return feedback;
  } finally {
    input.inFlightRef.current = false;
    usePodsStore.setState({ organizing: false });
  }
}

export function PodAutoEngine() {
  const enabled = useClientSettings((s) => s.workstreamsEnabled);
  const connectedIds = useConnectedEnvironmentIds();
  const operableIds = useEnvironmentsWithScope(
    connectedIds.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const threads = useAtomValue(environmentThreadShells.quietThreadShellsAtom);

  const readStatus = useAtomCommand(podCommands.status, { reportFailure: false });
  const readDigest = useAtomCommand(podCommands.digest, { reportFailure: false });
  const runOrganize = useAtomCommand(podCommands.organize, { reportFailure: false });
  const writeOptOut = useAtomCommand(podCommands.recordOptOut, { reportFailure: false });
  const setGroup = useOrchestrationCommand(threadEnvironment.setGroup, { reportFailure: false });

  const inFlightRef = useRef(false);

  const existingGroupIds = [
    ...new Set(
      threads
        .filter((t) => t.group != null && !isExcludedThread(t) && !isPodOrchestratorThread(t))
        .map((t) => t.group!.id),
    ),
  ]
    .toSorted()
    .join(",");

  const ungroupedSignature = threads
    .filter(
      (t) =>
        !t.group &&
        !isExcludedThread(t) &&
        !isPodOrchestratorThread(t) &&
        operableIds.has(t.environmentId),
    )
    .map((t) => {
      const prs = visibleThreadPullRequests(t.pullRequests).map(podPrKey).toSorted().join(",");
      return `${t.environmentId}:${t.id}:${t.latestRun?.runId ?? ""}:${t.latestRun?.status === "completed" ? "1" : "0"}:${t.branch ?? ""}:${prs}`;
    })
    .toSorted()
    .join("|");

  const organizeTriggerKey =
    ungroupedSignature || existingGroupIds ? `${ungroupedSignature}#${existingGroupIds}` : "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls organizer status across connected machines and publishes store actions
  useEffect(() => {
    if (!enabled || connectedIds.length === 0) {
      usePodsStore.setState({
        statuses: new Map(),
        areas: [],
        organizerId: null,
        runOrganizeNow: null,
        refreshStatuses: null,
        recordOptOut: null,
      });
      return;
    }
    let cancelled = false;
    const refresh = async () => {
      const next = new Map<EnvironmentId, PodOrganizerStatus>();
      await Promise.all(
        connectedIds.map(async (id) => {
          const res = await readStatus({ environmentId: id, input: {} });
          if (res._tag === "Success") next.set(id, res.value);
        }),
      );
      if (cancelled) return;
      const organizerId = resolvePodOrganizerFromStore(next, connectedIds, operableIds);
      const areas = resolvePodAreasFromStatuses(next, organizerId);
      usePodsStore.setState({ statuses: next, organizerId, areas });
    };

    usePodsStore.setState({
      refreshStatuses: refresh,
      runOrganizeNow: (force = true) =>
        executePodOrganizePass({
          enabled,
          force,
          connectedIds,
          operableIds,
          inFlightRef,
          readDigest,
          runOrganize,
          setGroup,
        }),
      recordOptOut: async (refs: readonly PodThreadRef[], optedOut: boolean) => {
        if (refs.length === 0) return;
        const targets = connectedIds.filter((id) => operableIds.has(id));
        if (targets.length === 0) return;
        await Promise.all(
          targets.map((environmentId) =>
            writeOptOut({
              environmentId,
              input: { threads: [...refs], optedOut },
            }),
          ),
        );
      },
    });

    void refresh();
    const timer = window.setInterval(() => void refresh(), STATUS_REFRESH_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [
    enabled,
    connectedIds,
    operableIds,
    readStatus,
    readDigest,
    runOrganize,
    writeOptOut,
    setGroup,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules debounced background auto-grouping when ungrouped threads, PRs, or Pods change
  useEffect(() => {
    if (!enabled || !organizeTriggerKey) return;
    const timer = window.setTimeout(() => {
      void executePodOrganizePass({
        enabled,
        force: false,
        connectedIds,
        operableIds,
        inFlightRef,
        readDigest,
        runOrganize,
        setGroup,
      });
    }, AUTO_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [enabled, organizeTriggerKey, connectedIds, operableIds, readDigest, runOrganize, setGroup]);

  return null;
}
