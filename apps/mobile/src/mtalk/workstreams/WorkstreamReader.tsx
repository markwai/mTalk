import { useAtomValue } from "@effect/atom-react";
import {
  briefReadPlan,
  briefReadState,
  chunks,
  failBriefReads,
  machineState,
  readDigestChunks,
} from "@t3tools/client-runtime/mtalk/workstreamEngine";
import { moveWorkstreamThreads } from "@t3tools/client-runtime/mtalk/workstreamOperations";
import { readWorkstreamTag, threadKey } from "@t3tools/client-runtime/mtalk/workstreams";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { workstreamLeadName } from "@t3tools/shared/mtalk/workstreamChat";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  type EnvironmentId,
  type WorkstreamDigest,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useEffect } from "react";
import { AppState } from "react-native";

import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { orchestrationEnvironment } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession, sessionHasScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import {
  createWorkstreamSyncQueue,
  isExcludedWorkstreamShell,
  nextWorkstreamWakeupDelayMs,
  shellSyncSignature,
} from "./logic";
import {
  clearPendingWorkstreamTag,
  isWorkstreamsEnabled,
  operableEnvironmentIdsAtom,
  updateWorkstreamStore,
  workstreamCommands,
  workstreamPendingDraftTagsAtom,
  workstreamsEnabledAtom,
  workstreamStoreAtom,
} from "./state";

let readingStatus = false;
const readingThreads = new Set<EnvironmentId>();
let readingBriefs = false;
let wakeupTimer: ReturnType<typeof setTimeout> | null = null;
let connectedBefore: readonly EnvironmentId[] = [];
let organizerBefore: EnvironmentId | null = null;
const evidenceCovered = new Map<string, string>();
const digestCovered = new Map<string, string>();
const briefReads = new Map<string, number>();
const retryAt = new Map<string, number>();
const applyingDraftTags = new Set<string>();

function clearWakeupTimer() {
  if (wakeupTimer !== null) {
    clearTimeout(wakeupTimer);
    wakeupTimer = null;
  }
}

function scheduleNextWakeup() {
  clearWakeupTimer();
  if (AppState.currentState === "background" || !isWorkstreamsEnabled()) return;
  const store = appAtomRegistry.get(workstreamStoreAtom);
  const delay = nextWorkstreamWakeupDelayMs(store.briefRechecks, retryAt, Date.now());
  if (delay === null) return;
  wakeupTimer = setTimeout(
    () => {
      wakeupTimer = null;
      if (AppState.currentState !== "background" && isWorkstreamsEnabled()) {
        void syncAllWorkstreams(false);
      }
    },
    Math.max(250, delay),
  );
}

function activeWorkstreamNamesFromShells(shells: readonly EnvironmentThreadShell[]): string[] {
  const names = new Set<string>();
  for (const s of shells) {
    if (s.deletedAt) continue;
    const tags = s.source.tags ?? [];
    const lead = workstreamLeadName(tags);
    if (lead !== undefined) names.add(lead);
    if (s.archivedAt) continue;
    const ws = readWorkstreamTag(tags);
    if (typeof ws === "string") names.add(ws);
  }
  return [...names].sort();
}

function invalidateReconnectedBriefs(
  connectedIds: readonly EnvironmentId[],
  organizer: EnvironmentId | null,
) {
  for (const id of connectedIds) {
    if (connectedBefore.includes(id) && (id !== organizer || id === organizerBefore)) {
      continue;
    }
    for (const key of briefReads.keys()) {
      const parsed = JSON.parse(key) as [string, string];
      if (parsed[0] === id) briefReads.delete(key);
    }
    retryAt.delete(`b:${id}`);
    updateWorkstreamStore((s) => ({
      briefMissing: new Map([...s.briefMissing].filter(([, machine]) => machine !== id)),
    }));
  }
  connectedBefore = connectedIds;
  organizerBefore = organizer;
}

async function applyPendingDraftTags() {
  const pending = appAtomRegistry.get(workstreamPendingDraftTagsAtom);
  const entries = Object.entries(pending);
  if (entries.length === 0) return;
  const shells = appAtomRegistry.get(environmentThreadShells.quietThreadShellsAtom);
  for (const [key, item] of entries) {
    if (applyingDraftTags.has(key)) continue;
    const shell = shells.find(
      (s) => s.environmentId === item.environmentId && s.id === item.threadId,
    );
    if (!shell) continue;
    if (readWorkstreamTag(shell.source.tags ?? []) === item.workstreamName) {
      clearPendingWorkstreamTag(key);
      continue;
    }
    applyingDraftTags.add(key);
    try {
      const failed = await moveWorkstreamThreads(
        [
          {
            environmentId: item.environmentId,
            threadId: item.threadId,
            tags: shell.source.tags ?? [],
          },
        ],
        item.workstreamName,
        false,
        {
          enabled: isWorkstreamsEnabled,
          tags: () => shell.source.tags ?? [],
          tag: (t, change) =>
            runAtomCommand(
              appAtomRegistry,
              orchestrationEnvironment.v2.dispatchCommand,
              {
                environmentId: t.environmentId,
                input: {
                  type: "thread.tag.set",
                  commandId: CommandId.make(uuidv4()),
                  threadId: t.threadId,
                  tag: change.tag,
                  tagged: change.enabled,
                },
              },
              { reportFailure: false, reportDefect: false },
            ),
          forget: async () => undefined,
        },
      );
      if (failed.length === 0) clearPendingWorkstreamTag(key);
    } finally {
      applyingDraftTags.delete(key);
    }
  }
}

async function runSyncOnce(force: boolean) {
  if (AppState.currentState === "background") return;
  if (!isWorkstreamsEnabled()) return;
  const initialPresentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const ids = [...initialPresentations.entries()]
    .filter(([, p]) => p.connection.phase === "connected")
    .map(([id]) => id);
  if (ids.length === 0) {
    connectedBefore = [];
    return;
  }

  // Prune backoff entries for disconnected machines.
  const connectedIdsSet = new Set(ids);
  for (const key of retryAt.keys()) {
    const machineId = key.slice(2) as EnvironmentId;
    if (!connectedIdsSet.has(machineId)) retryAt.delete(key);
  }

  if (force) {
    briefReads.clear();
    retryAt.clear();
  }

  await applyPendingDraftTags();

  // 1. Read workstream status from all connected Macs to elect organizer + accounts.
  if (!readingStatus) {
    readingStatus = true;
    try {
      const responses = await Promise.all(
        ids.map(async (id) => ({
          id,
          result: await runAtomCommand(
            appAtomRegistry,
            workstreamCommands.status,
            { environmentId: id, input: {} },
            { reportFailure: false, reportDefect: false },
          ),
        })),
      );
      const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
      const liveConnected = [...presentations.entries()]
        .filter(([, p]) => p.connection.phase === "connected")
        .map(([id]) => id);
      const operable = new Set(
        liveConnected.filter((id) =>
          sessionHasScope(
            appAtomRegistry.get(environmentSession.sessionStateAtom(id)),
            AuthOrchestrationOperateScope,
          ),
        ),
      );
      updateWorkstreamStore((s) => {
        const machineStatuses = new Map(s.machineStatuses);
        for (const { id, result } of responses) {
          if (result._tag === "Success") machineStatuses.set(id, result.value);
        }
        const nextMachine = machineState(machineStatuses, liveConnected, operable);
        const organizerSwitched =
          nextMachine.organizer !== null &&
          ((s.goalLinesOrganizer !== null && s.goalLinesOrganizer !== nextMachine.organizer) ||
            (s.suggestionsOrganizer !== null && s.suggestionsOrganizer !== nextMachine.organizer));
        return {
          machineStatuses,
          ...nextMachine,
          ...(organizerSwitched
            ? {
                goalLines: new Map(),
                goalLinesRead: new Set(),
                goalLinesOrganizer: nextMachine.organizer,
                suggestions: [],
                suggestionsCovers: null,
                suggestionsOrganizer: nextMachine.organizer,
              }
            : {}),
        };
      });
    } finally {
      readingStatus = false;
    }
  }

  const currentOrganizer = appAtomRegistry.get(workstreamStoreAtom).organizer;
  invalidateReconnectedBriefs(ids, currentOrganizer);

  // 2. Read evidence & digests for connected machines' non-excluded loaded threads.
  const freshShells = appAtomRegistry.get(environmentThreadShells.quietThreadShellsAtom);
  const hidden = appAtomRegistry.get(environmentThreadShells.hiddenThreadKeysAtom);
  const connectedSet = new Set(ids);
  const now = Date.now();
  const byMachine = new Map<EnvironmentId, EnvironmentThreadShell[]>();
  const signatures = new Map<string, string>();
  for (const s of freshShells) {
    if (!connectedSet.has(s.environmentId) || isExcludedWorkstreamShell(s, hidden)) continue;
    signatures.set(
      threadKey({ environmentId: s.environmentId, threadId: s.id }),
      shellSyncSignature(s),
    );
    const list = byMachine.get(s.environmentId) ?? [];
    list.push(s);
    byMachine.set(s.environmentId, list);
  }

  await Promise.all(
    [...byMachine.entries()].map(async ([id, shells]) => {
      if (readingThreads.has(id)) return;
      const needEvidence = shells.filter(
        (s) =>
          force ||
          evidenceCovered.get(threadKey({ environmentId: id, threadId: s.id })) !==
            signatures.get(threadKey({ environmentId: id, threadId: s.id })),
      );
      const needDigest = shells.filter(
        (s) =>
          force ||
          digestCovered.get(threadKey({ environmentId: id, threadId: s.id })) !==
            signatures.get(threadKey({ environmentId: id, threadId: s.id })),
      );
      if (!needEvidence.length && !needDigest.length) return;
      if (!force && now < (retryAt.get(`d:${id}`) ?? 0)) return;
      readingThreads.add(id);
      try {
        let ok = true;
        if (needEvidence.length) {
          for (const batch of chunks(needEvidence, 300)) {
            const r = await runAtomCommand(
              appAtomRegistry,
              workstreamCommands.evidence,
              { environmentId: id, input: { threadIds: batch.map((s) => s.id) } },
              { reportFailure: false, reportDefect: false },
            );
            if (r._tag !== "Success") {
              ok = false;
              break;
            }
            const batchKeys = new Set<string>();
            for (const s of batch) {
              const key = threadKey({ environmentId: id, threadId: s.id });
              batchKeys.add(key);
              evidenceCovered.set(key, signatures.get(key) ?? "");
            }
            const incoming = r.value;
            updateWorkstreamStore((st) => ({
              evidence: [...st.evidence.filter((e) => !batchKeys.has(threadKey(e))), ...incoming],
            }));
          }
        }
        if (needDigest.length) {
          const digestOk = await readDigestChunks<
            EnvironmentThreadShell,
            readonly WorkstreamDigest[]
          >(
            needDigest,
            async (batch) => {
              const r = await runAtomCommand(
                appAtomRegistry,
                workstreamCommands.digest,
                { environmentId: id, input: { threadIds: batch.map((s) => s.id) } },
                { reportFailure: false, reportDefect: false },
              );
              return r._tag === "Success" ? { ok: true, value: r.value } : { ok: false };
            },
            (batch, digests) => {
              const returned = new Set(digests.map(threadKey));
              const batchKeys = new Set<string>();
              for (const s of batch) {
                const key = threadKey({ environmentId: id, threadId: s.id });
                batchKeys.add(key);
                digestCovered.set(key, signatures.get(key) ?? "");
              }
              updateWorkstreamStore((st) => {
                const missing = new Set(st.digestMissing);
                for (const key of batchKeys) {
                  if (returned.has(key)) missing.delete(key);
                  else missing.add(key);
                }
                return {
                  digests: [...st.digests.filter((d) => !batchKeys.has(threadKey(d))), ...digests],
                  digestMissing: missing,
                  digestMachines: new Map(st.digestMachines).set(id, "ready"),
                };
              });
            },
          );
          if (!digestOk) {
            ok = false;
            updateWorkstreamStore((st) => ({
              digestMachines: new Map(st.digestMachines).set(id, "failed"),
            }));
          }
        }
        if (!ok) retryAt.set(`d:${id}`, Date.now() + 60_000);
        else retryAt.delete(`d:${id}`);
      } finally {
        readingThreads.delete(id);
      }
    }),
  );

  // 3. Read briefs & stored goals for known workstreams from connected Macs.
  const store = appAtomRegistry.get(workstreamStoreAtom);
  const names = activeWorkstreamNamesFromShells(
    appAtomRegistry.get(environmentThreadShells.quietThreadShellsAtom),
  );
  const machines = [...store.machineStatuses.keys()];
  if (!readingBriefs && names.length && machines.length) {
    const plan = briefReadPlan(
      names,
      machines,
      ids,
      briefReads,
      retryAt,
      store.briefRechecks,
      Date.now(),
    );
    if (plan.requests.length || plan.due.size) {
      readingBriefs = true;
      try {
        if (plan.due.size) updateWorkstreamStore({ briefRechecks: plan.rechecks });
        await Promise.all(
          plan.requests.map(async ({ id, names: batchNames }) => {
            for (let i = 0; i < batchNames.length; i += 1) {
              const name = batchNames[i]!;
              briefReads.set(JSON.stringify([id, name]), Date.now());
              const r = await runAtomCommand(
                appAtomRegistry,
                workstreamCommands.briefRead,
                { environmentId: id, input: { name } },
                { reportFailure: false, reportDefect: false },
              );
              if (r._tag !== "Success") {
                failBriefReads(briefReads, retryAt, id, batchNames.slice(i), Date.now());
                break;
              }
              retryAt.delete(`b:${id}`);
              updateWorkstreamStore((st) => briefReadState(name, id, r.value, st));
            }
          }),
        );
      } finally {
        readingBriefs = false;
      }
    }
  }

  scheduleNextWakeup();
}

const syncQueue = createWorkstreamSyncQueue(runSyncOnce);

async function syncAllWorkstreams(force = false) {
  await syncQueue.trigger(force);
}

/** Pull-to-refresh or post-write refresh: re-reads statuses, digests, and briefs from connected Macs. */
export async function refreshWorkstreamReader() {
  await syncAllWorkstreams(true);
}

const briefRechecksAtom = Atom.map(workstreamStoreAtom, (s) => s.briefRechecks);

/** Cheap root-level trigger key that avoids subscribing to `workstreamsDataAtom` / `groupWorkstreams`. */
const statusRevisionAtom = Atom.map(workstreamStoreAtom, (s) => s.statusRevision);
const readerSyncKeyAtom = Atom.make((get) => {
  const enabled = get(workstreamsEnabledAtom);
  if (!enabled) return "";
  const presentations = get(environmentPresentations.presentationsAtom);
  const connected = [...presentations.entries()]
    .filter(([, p]) => p.connection.phase === "connected")
    .map(([id]) => id)
    .sort();
  if (connected.length === 0) return "";
  const operable = get(operableEnvironmentIdsAtom);
  const providers = get(environmentPresentations.providersByEnvironmentAtom);
  const revision = get(statusRevisionAtom);
  const providerKey = connected
    .map((id) => {
      const list = providers.get(id) ?? [];
      const selection = get(serverEnvironment.settingsValueAtom(id))?.workstreamModelSelection;
      return `${revision}:${id}:${JSON.stringify(selection)}:${list.map((p) => `${p.instanceId}=${p.status}:${p.auth.status}:${p.auth.type ?? ""}:${p.models.length}:${p.enabled ? 1 : 0}`).join(",")}`;
    })
    .join(";");
  const shells = get(environmentThreadShells.quietThreadShellsAtom);
  const hidden = get(environmentThreadShells.hiddenThreadKeysAtom);
  const connectedSet = new Set(connected);
  const shellParts: string[] = [];
  for (const s of shells) {
    if (!connectedSet.has(s.environmentId) || s.deletedAt) continue;
    const tags = (s.source.tags ?? []).join(",");
    if (isExcludedWorkstreamShell(s, hidden)) {
      if (tags.includes("ws-lead:")) shellParts.push(`L:${s.environmentId}:${s.id}:${tags}`);
      continue;
    }
    shellParts.push(`${s.environmentId}:${s.id}:${shellSyncSignature(s)}:${tags}`);
  }
  const pendingDraftTags = get(workstreamPendingDraftTagsAtom);
  const briefRechecks = get(briefRechecksAtom);
  const pendingTagsKey = Object.keys(pendingDraftTags).sort().join(",");
  const recheckKey = [...briefRechecks.entries()]
    .map(([n, r]) => `${n}:${r.remaining}:${r.nextAt}`)
    .sort()
    .join(",");
  return `${connected.join(",")}|${operable.join(",")}|${providerKey}|${pendingTagsKey}|${recheckKey}|${shellParts.join(";")}`;
}).pipe(Atom.withLabel("mobile:mtalk:workstream-reader-key"));

/**
 * Foreground-only read sync for iOS/mobile: reads statuses, evidence, digests, and briefs from
 * connected Macs without running periodic model-backed placement or brief-write timers on mobile.
 */
export function WorkstreamReader() {
  const enabled = useAtomValue(workstreamsEnabledAtom);
  const syncKey = useAtomValue(readerSyncKeyAtom);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- foreground clock and AppState listener keep age labels and reads fresh while active
  useEffect(() => {
    if (!enabled) {
      clearWakeupTimer();
      connectedBefore = [];
      return;
    }
    const timer = setInterval(() => {
      if (AppState.currentState === "active") {
        updateWorkstreamStore({ now: Date.now() });
        if (
          [...appAtomRegistry.get(workstreamStoreAtom).machineStatuses.values()].some(
            (s) => s.state === "paused",
          )
        )
          void syncAllWorkstreams(false);
      }
    }, 60_000);
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        updateWorkstreamStore({ now: Date.now() });
        void syncAllWorkstreams(false);
      } else if (state === "background") {
        clearWakeupTimer();
      }
    });
    return () => {
      clearInterval(timer);
      clearWakeupTimer();
      sub.remove();
    };
  }, [enabled]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- incremental sync when connections, providers, scopes, or non-excluded thread signatures change
  useEffect(() => {
    if (!enabled || !syncKey) {
      connectedBefore = [];
      clearWakeupTimer();
      return;
    }
    const handle = setTimeout(() => {
      void syncAllWorkstreams(false);
    }, 150);
    return () => clearTimeout(handle);
  }, [enabled, syncKey]);

  return null;
}
