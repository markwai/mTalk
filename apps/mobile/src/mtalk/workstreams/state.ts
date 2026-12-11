import { useAtomValue } from "@effect/atom-react";
import { createWorkstreamCommands } from "@t3tools/client-runtime/mtalk/workstreamRpc";
import { dictionary, workstreamThread } from "@t3tools/client-runtime/mtalk/workstreamModel";
import { groupWorkstreams } from "@t3tools/client-runtime/mtalk/workstreams";
import { reconcileThreadPullRequestSnapshots } from "@t3tools/client-runtime/state/pull-requests";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type WorkstreamBrief,
  type WorkstreamDigest,
  type WorkstreamEvidence,
  type WorkstreamGoalLine,
  type WorkstreamSendReceipt,
  type WorkstreamStatus,
  type WorkstreamSuggestion,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import {
  pullRequestObservationKey,
  pullRequestObservationsAtom,
} from "../../state/pull-request-observations";
import { environmentSession, sessionHasScope, useEnvironmentScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";

export const workstreamCommands = createWorkstreamCommands(connectionAtomRuntime);

export interface WorkstreamClientState {
  readonly evidence: readonly WorkstreamEvidence[];
  readonly digests: readonly WorkstreamDigest[];
  readonly accounts: readonly string[];
  readonly organizer: EnvironmentId | null;
  readonly status: WorkstreamStatus | null;
  readonly machineStatuses: ReadonlyMap<EnvironmentId, WorkstreamStatus>;
  readonly organizerStatus: WorkstreamStatus | null;
  readonly goals: Record<string, string | null>;
  readonly goalLines: ReadonlyMap<string, WorkstreamGoalLine>;
  readonly goalLinesRead: ReadonlySet<string>;
  readonly suggestions: readonly WorkstreamSuggestion[];
  readonly suggestionsCovers: string | null;
  readonly briefs: Record<string, WorkstreamBrief | null>;
  readonly briefErrors: Record<string, boolean>;
  readonly digestMissing: ReadonlySet<string>;
  readonly digestMachines: ReadonlyMap<EnvironmentId, "ready" | "failed">;
  readonly briefMissing: ReadonlyMap<string, EnvironmentId>;
  readonly briefRechecks: ReadonlyMap<
    string,
    { remaining: number; nextAt: number; staleOnly?: boolean }
  >;
  readonly sendsByWorkstream: Record<string, readonly WorkstreamSendReceipt[]>;
  readonly dismissedUpdates: ReadonlySet<string>;
  readonly now: number;
}

export const INITIAL_WORKSTREAM_CLIENT_STATE: WorkstreamClientState = {
  evidence: [],
  digests: [],
  accounts: [],
  organizer: null,
  status: null,
  machineStatuses: new Map(),
  organizerStatus: null,
  goals: dictionary<string | null>(),
  goalLines: new Map(),
  goalLinesRead: new Set(),
  suggestions: [],
  suggestionsCovers: null,
  briefs: dictionary<WorkstreamBrief | null>(),
  briefErrors: dictionary<boolean>(),
  digestMissing: new Set(),
  digestMachines: new Map(),
  briefMissing: new Map(),
  briefRechecks: new Map(),
  sendsByWorkstream: dictionary<readonly WorkstreamSendReceipt[]>(),
  dismissedUpdates: new Set(),
  now: Date.now(),
};

export const workstreamStoreAtom = Atom.make<WorkstreamClientState>(
  INITIAL_WORKSTREAM_CLIENT_STATE,
).pipe(Atom.keepAlive, Atom.withLabel("mobile:mtalk:workstreams"));

export function updateWorkstreamStore(
  patch:
    | Partial<WorkstreamClientState>
    | ((s: WorkstreamClientState) => Partial<WorkstreamClientState>),
) {
  appAtomRegistry.update(workstreamStoreAtom, (current) => ({
    ...current,
    ...(typeof patch === "function" ? patch(current) : patch),
  }));
}

export const workstreamsEnabledAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferences)) return true;
  return preferences.value.workstreamsEnabled !== false;
}).pipe(Atom.keepAlive, Atom.withLabel("mobile:mtalk:workstreams-enabled"));

export function isWorkstreamsEnabled() {
  return appAtomRegistry.get(workstreamsEnabledAtom);
}

export const workstreamsDataAtom = Atom.make((get) => {
  const enabled = get(workstreamsEnabledAtom);
  const rawShells = get(environmentThreadShells.quietThreadShellsAtom);
  if (!enabled) {
    return {
      shells: rawShells,
      threads: [],
      workstreams: [],
      ungrouped: [],
      needsYou: [],
      needsYouPrs: [],
      needsYouCount: 0,
      ungroupedInReview: [],
    };
  }
  const observations = get(pullRequestObservationsAtom);
  const shells =
    observations.size === 0
      ? rawShells
      : rawShells.map((t) =>
          t.pullRequests.length === 0
            ? t
            : {
                ...t,
                pullRequests: reconcileThreadPullRequestSnapshots(t.pullRequests, (link) =>
                  observations.get(pullRequestObservationKey(t.environmentId, link)),
                ),
              },
        );
  const projects = get(environmentProjects.projectsAtom);
  const hidden = get(environmentThreadShells.hiddenThreadKeysAtom);
  const store = get(workstreamStoreAtom);
  const presentations = get(environmentPresentations.presentationsAtom);
  const threads = shells.map((t) => ({
    ...workstreamThread(t, projects, store.evidence, store.digests, store.now, hidden, shells),
    ...(t.archivedAt && t.source.tags?.some((tag) => tag.startsWith("ws-lead:"))
      ? { tags: [...(t.source.tags ?? []), "ws-lead-archived"] }
      : {}),
    automaticEligible:
      sessionHasScope(
        get(environmentSession.sessionStateAtom(t.environmentId)),
        AuthOrchestrationOperateScope,
      ) && presentations.get(t.environmentId)?.connection.phase === "connected",
  }));
  return {
    shells,
    threads,
    ...groupWorkstreams(threads, store.accounts, store.now),
  };
}).pipe(Atom.withLabel("mobile:mtalk:workstreams-data"));

export function useWorkstreams() {
  const enabled = useAtomValue(workstreamsEnabledAtom);
  const data = useAtomValue(workstreamsDataAtom);
  const store = useAtomValue(workstreamStoreAtom);
  const environments = useEnvironments();
  return { ...data, ...store, environments, enabled };
}

export function useWorkstreamAvailability(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const canOperateScope = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  if (!environmentId) {
    return {
      connected: false,
      canOperate: false,
      reason: gt`No connected Mac is available.`,
    };
  }
  const presentation = presentations.get(environmentId);
  const connected = presentation?.connection.phase === "connected";
  const label = presentation?.entry.target.label ?? gt`This Mac`;
  const canOperate = connected && canOperateScope;
  const reason = !connected
    ? gt`${{ label }} is offline.`
    : !canOperateScope
      ? gt`Read-only access on ${{ label }}.`
      : null;
  return { connected, canOperate, reason };
}

export function useWorkstreamWriteAccess() {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  return [...presentations.entries()].some(
    ([id, p]) =>
      p.connection.phase === "connected" &&
      sessionHasScope(
        appAtomRegistry.get(environmentSession.sessionStateAtom(id)),
        AuthOrchestrationOperateScope,
      ),
  );
}
