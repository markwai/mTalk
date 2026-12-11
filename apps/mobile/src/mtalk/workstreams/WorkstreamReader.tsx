import {
  briefReadPlan,
  briefReadState,
  chunks,
  failBriefReads,
  machineState,
  readDigestChunks,
} from "@t3tools/client-runtime/mtalk/workstreamEngine";
import { threadKey, workstreamNames } from "@t3tools/client-runtime/mtalk/workstreams";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type WorkstreamDigest,
} from "@t3tools/contracts";
import { useEffect } from "react";
import { AppState } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession, sessionHasScope } from "../../state/session";
import {
  isWorkstreamsEnabled,
  updateWorkstreamStore,
  useWorkstreams,
  workstreamCommands,
  workstreamsDataAtom,
  workstreamStoreAtom,
} from "./state";

let readingStatus = false;
const readingThreads = new Set<EnvironmentId>();
let readingBriefs = false;
const evidenceCovered = new Map<string, string>();
const digestCovered = new Map<string, string>();
const briefReads = new Map<string, number>();
const retryAt = new Map<string, number>();

async function syncAllWorkstreams(force = false) {
  if (AppState.currentState !== "active") return;
  if (!isWorkstreamsEnabled()) return;
  const initialPresentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const ids = [...initialPresentations.entries()]
    .filter(([, p]) => p.connection.phase === "connected")
    .map(([id]) => id);
  if (ids.length === 0) return;
  const current = appAtomRegistry.get(workstreamsDataAtom);

  if (force) {
    briefReads.clear();
    retryAt.clear();
  }

  // 1. Read workstream status from all connected Macs to elect organizer + accounts.
  if (!readingStatus) {
    readingStatus = true;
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
    readingStatus = false;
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
      return {
        machineStatuses,
        ...machineState(machineStatuses, liveConnected, operable),
      };
    });
  }

  // 2. Read evidence & digests for connected machines' loaded threads.
  const now = Date.now();
  const byMachine = new Map<EnvironmentId, EnvironmentThreadShell[]>();
  for (const s of current.shells) {
    if (!ids.includes(s.environmentId) || s.archivedAt || s.deletedAt) continue;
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
          evidenceCovered.get(threadKey({ environmentId: id, threadId: s.id })) !== s.updatedAt,
      );
      const needDigest = shells.filter(
        (s) =>
          force ||
          digestCovered.get(threadKey({ environmentId: id, threadId: s.id })) !== s.updatedAt,
      );
      if (!needEvidence.length && !needDigest.length) return;
      if (!force && now < (retryAt.get(`d:${id}`) ?? 0)) return;
      readingThreads.add(id);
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
          for (const s of batch) {
            evidenceCovered.set(threadKey({ environmentId: id, threadId: s.id }), s.updatedAt);
          }
          const incoming = r.value;
          if (incoming.length) {
            const incomingKeys = new Set(incoming.map(threadKey));
            updateWorkstreamStore((st) => ({
              evidence: [
                ...st.evidence.filter((e) => !incomingKeys.has(threadKey(e))),
                ...incoming,
              ],
            }));
          }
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
            for (const s of batch) {
              digestCovered.set(threadKey({ environmentId: id, threadId: s.id }), s.updatedAt);
            }
            updateWorkstreamStore((st) => {
              const missing = new Set(st.digestMissing);
              for (const s of batch) {
                const key = threadKey({ environmentId: id, threadId: s.id });
                if (returned.has(key)) missing.delete(key);
                else missing.add(key);
              }
              return {
                digests: [...st.digests.filter((d) => !returned.has(threadKey(d))), ...digests],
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
      readingThreads.delete(id);
    }),
  );

  // 3. Read briefs & stored goals for known workstreams from connected Macs.
  const store = appAtomRegistry.get(workstreamStoreAtom);
  const names = workstreamNames(appAtomRegistry.get(workstreamsDataAtom).threads);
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
    if (plan.requests.length) {
      readingBriefs = true;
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
            updateWorkstreamStore((st) => briefReadState(name, id, r.value, st));
          }
        }),
      );
      readingBriefs = false;
    }
  }
}

/** Pull-to-refresh or post-write refresh: re-reads statuses, digests, and briefs from connected Macs. */
export async function refreshWorkstreamReader() {
  await syncAllWorkstreams(true);
}

/**
 * Foreground-only read sync for iOS/mobile: reads statuses, evidence, digests, and briefs from
 * connected Macs without running periodic model-backed placement or brief-write timers on mobile.
 */
export function WorkstreamReader() {
  const data = useWorkstreams();
  const connectedIds = [...data.environments.presentationById.entries()]
    .filter(([, p]) => p.connection.phase === "connected")
    .map(([id]) => id);
  const syncKey = `${[...connectedIds].sort().join(",")}:${data.shells.length}:${data.workstreams.length}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- foreground clock and AppState listener keep age labels and reads fresh while active
  useEffect(() => {
    if (!data.enabled) return;
    const timer = setInterval(() => {
      if (AppState.currentState === "active") {
        updateWorkstreamStore({ now: Date.now() });
      }
    }, 60_000);
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        updateWorkstreamStore({ now: Date.now() });
        void syncAllWorkstreams(false);
      }
    });
    return () => {
      clearInterval(timer);
      sub.remove();
    };
  }, [data.enabled]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sync workstream statuses, digests, and briefs when connections or threads change
  useEffect(() => {
    if (!data.enabled || syncKey.startsWith(":")) return;
    void syncAllWorkstreams(false);
  }, [data.enabled, syncKey]);

  return null;
}
