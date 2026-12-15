import { useAtomValue } from "@effect/atom-react";
import { createWorkstreamCommands } from "@t3tools/client-runtime/mtalk/workstreamRpc";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { dictionary, workstreamThread } from "@t3tools/client-runtime/mtalk/workstreamModel";
import { groupWorkstreams, threadKey } from "@t3tools/client-runtime/mtalk/workstreams";
import { reconcileThreadPullRequestSnapshots } from "@t3tools/client-runtime/state/pull-requests";
import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ThreadId,
  type CommandId,
  type WorkstreamBrief,
  type WorkstreamBuildPlan,
  type WorkstreamDigest,
  type WorkstreamEvidence,
  type WorkstreamGoalLine,
  type WorkstreamSendReceipt,
  type WorkstreamSendTarget,
  type WorkstreamStatus,
  type WorkstreamSuggestion,
  type WorkstreamThread,
} from "@t3tools/contracts";
import type { SuggestionStore } from "@t3tools/client-runtime/mtalk/workstreamSuggestions";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import {
  pullRequestObservationKey,
  pullRequestObservationsAtom,
} from "../../state/pull-request-observations";
import { environmentSession, sessionHasScope, useEnvironmentScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";

export const workstreamCommands = createWorkstreamCommands(connectionAtomRuntime);

const MAX_DISMISSED_UPDATES = 200;
const MAX_PENDING_DRAFT_TAGS = 50;

export interface WorkstreamComposerDraft {
  readonly text: string;
  readonly textMachine: EnvironmentId | null;
  readonly target: WorkstreamSendTarget;
  readonly targetMachine: EnvironmentId | null;
  readonly pendingSend: { readonly key: string; readonly sendId: string } | null;
  readonly error: string | null;
}

export const EMPTY_WORKSTREAM_COMPOSER_DRAFT: WorkstreamComposerDraft = {
  text: "",
  textMachine: null,
  target: { type: "auto" },
  targetMachine: null,
  pendingSend: null,
  error: null,
};

export interface PendingWorkstreamRename {
  readonly from: string;
  readonly to: string;
  readonly merge: boolean;
  readonly operationId: CommandId;
  readonly authority: EnvironmentId | null;
  readonly threads: readonly Pick<
    WorkstreamThread,
    "environmentId" | "threadId" | "tags" | "automaticEligible"
  >[];
  readonly missing: readonly Pick<WorkstreamThread, "environmentId" | "threadId" | "tags">[];
  readonly recordError: boolean;
}

export interface PendingWorkstreamDraftTag {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workstreamName: string;
}

export interface BuildWorkstreamDraft {
  readonly plan: WorkstreamBuildPlan;
  readonly name: string;
  readonly projectKey: string;
  readonly gather: ReadonlySet<string>;
  readonly start: ReadonlySet<number>;
  /** Fixed per plan so Create retry after a partial failure does not start a thread twice. */
  readonly sendIds: readonly string[];
  readonly state: "planned" | "creating" | "failed";
  readonly refusal: string;
}

export type WorkstreamGoalZoom = 1 | 2 | 3;

export interface WorkstreamClientState {
  readonly evidence: readonly WorkstreamEvidence[];
  readonly digests: readonly WorkstreamDigest[];
  readonly accounts: readonly string[];
  readonly organizer: EnvironmentId | null;
  readonly status: WorkstreamStatus | null;
  readonly statusRevision: number;
  readonly machineStatuses: ReadonlyMap<EnvironmentId, WorkstreamStatus>;
  readonly organizerStatus: WorkstreamStatus | null;
  readonly goals: Record<string, string | null>;
  readonly goalLines: ReadonlyMap<string, WorkstreamGoalLine>;
  readonly goalLinesRead: ReadonlySet<string>;
  readonly goalLinesOrganizer: EnvironmentId | null;
  readonly suggestions: readonly WorkstreamSuggestion[];
  readonly suggestionsCovers: string | null;
  readonly suggestionsOrganizer: EnvironmentId | null;
  readonly briefs: Record<string, WorkstreamBrief | null>;
  readonly briefErrors: Record<string, boolean>;
  readonly briefAttempts: ReadonlyMap<string, number>;
  readonly digestMissing: ReadonlySet<string>;
  readonly digestMachines: ReadonlyMap<EnvironmentId, "ready" | "failed">;
  readonly briefMissing: ReadonlyMap<string, EnvironmentId>;
  readonly briefRechecks: ReadonlyMap<
    string,
    { remaining: number; nextAt: number; staleOnly?: boolean }
  >;
  readonly sendsByWorkstream: Record<string, readonly WorkstreamSendReceipt[]>;
  readonly pendingRename: PendingWorkstreamRename | null;
  readonly pendingDraftTags: Record<string, PendingWorkstreamDraftTag>;
  readonly clearedDraftTags: ReadonlySet<string>;
  readonly dismissedUpdates: ReadonlySet<string>;
  readonly now: number;
}

export const INITIAL_WORKSTREAM_CLIENT_STATE: WorkstreamClientState = {
  evidence: [],
  digests: [],
  accounts: [],
  organizer: null,
  status: null,
  statusRevision: 0,
  machineStatuses: new Map(),
  organizerStatus: null,
  goals: dictionary<string | null>(),
  goalLines: new Map(),
  goalLinesRead: new Set(),
  goalLinesOrganizer: null,
  suggestions: [],
  suggestionsCovers: null,
  suggestionsOrganizer: null,
  briefs: dictionary<WorkstreamBrief | null>(),
  briefErrors: dictionary<boolean>(),
  briefAttempts: new Map(),
  digestMissing: new Set(),
  digestMachines: new Map(),
  briefMissing: new Map(),
  briefRechecks: new Map(),
  sendsByWorkstream: dictionary<readonly WorkstreamSendReceipt[]>(),
  pendingRename: null,
  pendingDraftTags: dictionary<PendingWorkstreamDraftTag>(),
  clearedDraftTags: new Set(),
  dismissedUpdates: new Set(),
  now: Date.now(),
};

export const workstreamStoreAtom = Atom.make<WorkstreamClientState>(
  INITIAL_WORKSTREAM_CLIENT_STATE,
).pipe(Atom.keepAlive, Atom.withLabel("mobile:mtalk:workstreams"));

// Dedicated atom keeps composer keystrokes isolated from Overview and store subscribers.
export const workstreamComposerDraftsAtom = Atom.make<Record<string, WorkstreamComposerDraft>>(
  dictionary<WorkstreamComposerDraft>(),
).pipe(Atom.keepAlive, Atom.withLabel("mobile:mtalk:workstreams-composer-drafts"));

// Dedicated atoms keep Build a workstream edits and Goal map zoom isolated from store subscribers.
export const workstreamBuildDraftAtom = Atom.make<BuildWorkstreamDraft | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:mtalk:workstreams-build-draft"),
);

export const workstreamBuildPromptAtom = Atom.make<string>("").pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:mtalk:workstreams-build-prompt"),
);

export const workstreamGoalZoomAtom = Atom.make<WorkstreamGoalZoom>(1).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:mtalk:workstreams-goal-zoom"),
);

export const mobileSuggestionStore: SuggestionStore = {
  getState: () => {
    const s = appAtomRegistry.get(workstreamStoreAtom);
    return { organizer: s.organizer, suggestions: s.suggestions };
  },
  setState: (update) => {
    updateWorkstreamStore((s) => {
      const next = update({ suggestions: s.suggestions });
      return {
        suggestions: next.suggestions,
        ...(next.suggestionsCovers !== undefined
          ? { suggestionsCovers: next.suggestionsCovers }
          : {}),
      };
    });
  },
};

// Narrow derived atoms keep workstreamsDataAtom insulated from brief, receipt, and draft writes.
const workstreamEvidenceAtom = Atom.map(workstreamStoreAtom, (s) => s.evidence);
const workstreamDigestsAtom = Atom.map(workstreamStoreAtom, (s) => s.digests);
const workstreamNowAtom = Atom.map(workstreamStoreAtom, (s) => s.now);
const workstreamAccountsAtom = Atom.map(workstreamStoreAtom, (s) => s.accounts);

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

export function updateWorkstreamComposerDraft(
  name: string,
  patch:
    | Partial<WorkstreamComposerDraft>
    | ((current: WorkstreamComposerDraft) => WorkstreamComposerDraft),
  expectedSendId?: string,
) {
  appAtomRegistry.update(workstreamComposerDraftsAtom, (current) => {
    const prior = current[name] ?? EMPTY_WORKSTREAM_COMPOSER_DRAFT;
    if (expectedSendId !== undefined && prior.pendingSend?.sendId !== expectedSendId)
      return current;
    const next = typeof patch === "function" ? patch(prior) : { ...prior, ...patch };
    return dictionary<WorkstreamComposerDraft>(current, { [name]: next });
  });
}

export function editWorkstreamComposerDraft(name: string, machine: EnvironmentId, text: string) {
  updateWorkstreamComposerDraft(name, (current) => ({
    ...current,
    text,
    textMachine: text ? (current.textMachine ?? machine) : null,
    targetMachine:
      current.targetMachine ?? (!text && current.pendingSend ? current.textMachine : null),
    error: null,
  }));
}

export function workstreamComposerTarget(
  draft: WorkstreamComposerDraft,
  machine: EnvironmentId | null,
) {
  if (draft.textMachine !== null && draft.textMachine !== machine) return null;
  if (draft.targetMachine !== null && draft.targetMachine !== machine) return null;
  return draft.target;
}

const targetTypes = ["auto", "lead", "new"] as const;

export function workstreamTargetActionId(
  machine: EnvironmentId | null,
  type: (typeof targetTypes)[number],
) {
  return JSON.stringify([machine, type]);
}

export function selectWorkstreamComposerTarget(
  name: string,
  machine: EnvironmentId,
  id: string,
  openMembers: readonly WorkstreamThread[],
) {
  const type = targetTypes.find((t) => workstreamTargetActionId(machine, t) === id);
  let target: WorkstreamSendTarget;
  if (type) {
    target = { type };
  } else {
    const member = openMembers.find(
      (m) => m.environmentId === machine && `thread:${threadKey(m)}` === id,
    );
    if (!member) return;
    target = { type: "thread", environmentId: machine, threadId: member.threadId };
  }
  updateWorkstreamComposerDraft(name, (current) => ({
    ...current,
    target,
    targetMachine: machine,
    textMachine: current.text ? machine : null,
  }));
}

export const workstreamPendingDraftTagsAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  const persisted = AsyncResult.isSuccess(preferences)
    ? (preferences.value.workstreamPendingDraftTags ?? [])
    : [];
  const store = get(workstreamStoreAtom);
  const mem = store.pendingDraftTags;
  const cleared = store.clearedDraftTags;
  if (persisted.length === 0) return mem;
  const merged = dictionary<PendingWorkstreamDraftTag>();
  for (const item of persisted) {
    const environmentId = EnvironmentId.make(item.environmentId);
    const threadId = ThreadId.make(item.threadId);
    const key = threadKey({ environmentId, threadId });
    if (cleared.has(key)) continue;
    merged[key] = {
      environmentId,
      threadId,
      workstreamName: item.workstreamName,
    };
  }
  for (const [key, item] of Object.entries(mem)) {
    merged[key] = item;
  }
  return merged;
}).pipe(Atom.withLabel("mobile:mtalk:workstreams-pending-draft-tags"));

export function registerPendingWorkstreamTag(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  workstreamName: string,
) {
  const key = threadKey({ environmentId, threadId });
  const entry = {
    environmentId: String(environmentId),
    threadId: String(threadId),
    workstreamName,
  };
  updateWorkstreamStore((s) => {
    const clearedDraftTags = new Set(s.clearedDraftTags);
    clearedDraftTags.delete(key);
    return {
      pendingDraftTags: dictionary<PendingWorkstreamDraftTag>(s.pendingDraftTags, {
        [key]: { environmentId, threadId, workstreamName },
      }),
      clearedDraftTags,
    };
  });
  void runAtomCommand(
    appAtomRegistry,
    saveMobilePreferences,
    {
      transform: (current) => {
        const prior = (current.workstreamPendingDraftTags ?? []).filter(
          (item) =>
            !(item.environmentId === entry.environmentId && item.threadId === entry.threadId),
        );
        return {
          workstreamPendingDraftTags: [...prior, entry].slice(-MAX_PENDING_DRAFT_TAGS),
        };
      },
    },
    { reportFailure: false, reportDefect: false },
  );
}

export function clearPendingWorkstreamTags(keys: readonly string[]) {
  if (keys.length === 0) return;
  const prefsLoaded = AsyncResult.isSuccess(appAtomRegistry.get(mobilePreferencesAtom));
  const active = appAtomRegistry.get(workstreamPendingDraftTagsAtom);
  const toClear = prefsLoaded ? keys.filter((key) => active[key] !== undefined) : keys;
  if (toClear.length === 0) return;
  const clearSet = new Set(toClear);
  updateWorkstreamStore((s) => {
    const next = dictionary<PendingWorkstreamDraftTag>(s.pendingDraftTags);
    const clearedDraftTags = new Set(s.clearedDraftTags);
    for (const key of clearSet) {
      delete next[key];
      clearedDraftTags.add(key);
    }
    return { pendingDraftTags: next, clearedDraftTags };
  });
  void runAtomCommand(
    appAtomRegistry,
    saveMobilePreferences,
    {
      transform: (current) => {
        const prior = current.workstreamPendingDraftTags ?? [];
        const filtered = prior.filter((item) => {
          const itemKey = threadKey({
            environmentId: EnvironmentId.make(item.environmentId),
            threadId: ThreadId.make(item.threadId),
          });
          return !clearSet.has(itemKey);
        });
        return { workstreamPendingDraftTags: filtered };
      },
    },
    { reportFailure: false, reportDefect: false },
  );
}

export function clearPendingWorkstreamTag(key: string) {
  clearPendingWorkstreamTags([key]);
}

export const workstreamDismissedUpdatesAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  const persisted = AsyncResult.isSuccess(preferences)
    ? (preferences.value.workstreamDismissedUpdates ?? [])
    : [];
  const mem = get(workstreamStoreAtom).dismissedUpdates;
  if (persisted.length === 0) return mem;
  if (mem.size === 0) return new Set(persisted);
  return new Set([...persisted, ...mem]);
}).pipe(Atom.withLabel("mobile:mtalk:workstreams-dismissed-updates"));

export function dismissWorkstreamUpdate(key: string) {
  let nextList: string[] = [];
  const prefs = appAtomRegistry.get(mobilePreferencesAtom);
  const persisted = AsyncResult.isSuccess(prefs)
    ? (prefs.value.workstreamDismissedUpdates ?? [])
    : [];
  updateWorkstreamStore((s) => {
    const next = new Set([...persisted, ...s.dismissedUpdates, key]);
    nextList = [...next].slice(-MAX_DISMISSED_UPDATES);
    return { dismissedUpdates: new Set(nextList) };
  });
  void runAtomCommand(
    appAtomRegistry,
    saveMobilePreferences,
    { workstreamDismissedUpdates: nextList },
    { reportFailure: false, reportDefect: false },
  );
}

export const workstreamsEnabledAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferences)) return true;
  return preferences.value.workstreamsEnabled !== false;
}).pipe(Atom.keepAlive, Atom.withLabel("mobile:mtalk:workstreams-enabled"));

export function isWorkstreamsEnabled() {
  return appAtomRegistry.get(workstreamsEnabledAtom);
}

export const operableEnvironmentIdsAtom = Atom.make((get) => {
  const presentations = get(environmentPresentations.presentationsAtom);
  const ids: EnvironmentId[] = [];
  for (const [id, p] of presentations.entries()) {
    if (
      p.connection.phase === "connected" &&
      sessionHasScope(get(environmentSession.sessionStateAtom(id)), AuthOrchestrationOperateScope)
    ) {
      ids.push(id);
    }
  }
  ids.sort();
  return ids as readonly EnvironmentId[];
}).pipe(Atom.withLabel("mobile:mtalk:workstreams-operable-envs"));

export const workstreamWriteAccessAtom = Atom.map(
  operableEnvironmentIdsAtom,
  (ids) => ids.length > 0,
).pipe(Atom.withLabel("mobile:mtalk:workstreams-write-access"));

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
  const evidence = get(workstreamEvidenceAtom);
  const digests = get(workstreamDigestsAtom);
  const now = get(workstreamNowAtom);
  const accounts = get(workstreamAccountsAtom);
  const presentations = get(environmentPresentations.presentationsAtom);
  const threads = shells.map((t) => ({
    ...workstreamThread(t, projects, evidence, digests, now, hidden, shells),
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
    ...groupWorkstreams(threads, accounts, now),
  };
}).pipe(Atom.withLabel("mobile:mtalk:workstreams-data"));

export function useWorkstreams() {
  const enabled = useAtomValue(workstreamsEnabledAtom);
  const data = useAtomValue(workstreamsDataAtom);
  const store = useAtomValue(workstreamStoreAtom);
  const dismissedUpdates = useAtomValue(workstreamDismissedUpdatesAtom);
  const environments = useEnvironments();
  return { ...data, ...store, dismissedUpdates, environments, enabled };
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
  return useAtomValue(workstreamWriteAccessAtom);
}
