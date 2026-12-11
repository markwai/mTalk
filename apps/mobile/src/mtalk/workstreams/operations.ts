import { briefContext, briefWriteState } from "@t3tools/client-runtime/mtalk/workstreamEngine";
import {
  dictionary,
  snapshotPrs,
  workstreamGoal,
} from "@t3tools/client-runtime/mtalk/workstreamModel";
import {
  moveWorkstreamThreads,
  renameWorkstreamThreads,
} from "@t3tools/client-runtime/mtalk/workstreamOperations";
import {
  coveredActivity,
  threadKey,
  validWorkstreamName,
  type Workstream,
} from "@t3tools/client-runtime/mtalk/workstreams";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  type EnvironmentId,
  type WorkstreamSendTarget,
  type WorkstreamThread,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useRef } from "react";

import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { orchestrationEnvironment } from "../../state/orchestration";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { environmentProjects, projectEnvironment } from "../../state/projects";
import { environmentSession, sessionHasScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  buildWorkstreamSnapshotMembers,
  mergeWorkstreamReceipts,
  resolveWorkstreamMainProjectId,
} from "./logic";
import {
  clearPendingWorkstreamTag,
  isWorkstreamsEnabled,
  updateWorkstreamStore,
  useWorkstreams,
  workstreamCommands,
  workstreamComposerDraftsAtom,
  workstreamStoreAtom,
  type WorkstreamComposerDraft,
} from "./state";

export {
  buildWorkstreamSnapshotMembers,
  mergeWorkstreamReceipts,
  resolveWorkstreamMainProjectId,
} from "./logic";

export function useWorkstreamMoves() {
  const dispatch = useAtomCommand(orchestrationEnvironment.v2.dispatchCommand, {
    reportFailure: false,
  });
  const forget = useAtomCommand(workstreamCommands.forget, { reportFailure: false });
  return async (
    threads: readonly Pick<WorkstreamThread, "environmentId" | "threadId" | "tags">[],
    name: string | null | undefined,
    automatic = false,
  ) => {
    const organizer = appAtomRegistry.get(workstreamStoreAtom).organizer;
    return moveWorkstreamThreads(threads, name, automatic, {
      enabled: isWorkstreamsEnabled,
      tags: (t) =>
        appAtomRegistry.get(
          environmentThreadShells.threadShellAtom(scopeThreadRef(t.environmentId, t.threadId)),
        )?.source.tags ?? t.tags,
      tag: (t, change) =>
        dispatch({
          environmentId: t.environmentId,
          input: {
            type: "thread.tag.set",
            commandId: CommandId.make(uuidv4()),
            threadId: t.threadId,
            tag: change.tag,
            tagged: change.enabled,
          },
        }),
      forget: async (succeeded) => {
        if (!automatic) {
          for (const t of succeeded) clearPendingWorkstreamTag(threadKey(t));
        }
        if (!automatic && organizer) {
          const cleared = await forget({
            environmentId: organizer,
            input: {
              threads: succeeded.map((t) => ({
                environmentId: t.environmentId,
                threadId: t.threadId,
              })),
            },
          });
          if (cleared._tag === "Success") {
            updateWorkstreamStore((s) => {
              const clear = (status: typeof s.status) =>
                status
                  ? {
                      ...status,
                      placements: status.placements.filter(
                        (p) =>
                          !succeeded.some(
                            (t) => t.environmentId === p.environmentId && t.threadId === p.threadId,
                          ),
                      ),
                    }
                  : null;
              const machineStatuses = new Map(s.machineStatuses);
              const prior = machineStatuses.get(organizer);
              if (prior) machineStatuses.set(organizer, clear(prior)!);
              return {
                status: clear(s.status),
                organizerStatus: clear(s.organizerStatus),
                machineStatuses,
              };
            });
          }
        }
      },
    });
  };
}

export function useWorkstreamRename() {
  const move = useWorkstreamMoves();
  const readBrief = useAtomCommand(workstreamCommands.briefRead, { reportFailure: false });
  const rename = useAtomCommand(workstreamCommands.rename, { reportFailure: false });
  return async (
    threads: readonly Pick<
      WorkstreamThread,
      "environmentId" | "threadId" | "tags" | "automaticEligible"
    >[],
    input: {
      readonly from: string;
      readonly to: string;
      readonly merge: boolean;
      readonly authority?: EnvironmentId | null;
      readonly operationId?: CommandId;
    },
  ) => {
    const trimmedTo = input.to.trim();
    if (!validWorkstreamName(trimmedTo) || trimmedTo === input.from) {
      return { missing: [], recordError: false, invalidName: true as const };
    }
    const operationId = input.operationId ?? CommandId.make(uuidv4());
    const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
    const machines = [...presentations.entries()]
      .filter(
        ([id, p]) =>
          p.connection.phase === "connected" &&
          sessionHasScope(
            appAtomRegistry.get(environmentSession.sessionStateAtom(id)),
            AuthOrchestrationOperateScope,
          ),
      )
      .map(([id]) => id);
    const authority = input.authority ?? appAtomRegistry.get(workstreamStoreAtom).organizer;
    const result = await renameWorkstreamThreads(
      threads,
      { from: input.from, to: trimmedTo, merge: input.merge },
      {
        organizer: authority,
        available: async (id) =>
          (await readBrief({ environmentId: id, input: { name: input.from } }))._tag === "Success",
        machines,
        move: (items, targetName) => move(items, targetName),
        rename: (id, body) => rename({ environmentId: id, input: { ...body, operationId } }),
      },
    );
    if (result.missing.length === 0 && !result.recordError) {
      updateWorkstreamStore((st) => {
        const nextBriefs = dictionary(st.briefs);
        const nextGoals = dictionary(st.goals);
        if (!input.merge || !nextBriefs[trimmedTo]) {
          const sourceBrief = st.briefs[input.from];
          if (sourceBrief !== undefined) {
            nextBriefs[trimmedTo] = sourceBrief ? { ...sourceBrief, name: trimmedTo } : null;
          }
        }
        if (!input.merge || !nextGoals[trimmedTo]) {
          if (st.goals[input.from] !== undefined) {
            nextGoals[trimmedTo] = st.goals[input.from] ?? null;
          }
        }
        delete nextBriefs[input.from];
        delete nextGoals[input.from];

        const briefMissing = new Map(st.briefMissing);
        const sourceMissing = briefMissing.get(input.from);
        briefMissing.delete(input.from);
        if (nextBriefs[trimmedTo]) briefMissing.delete(trimmedTo);
        else if (!input.merge && sourceMissing !== undefined) {
          briefMissing.set(trimmedTo, sourceMissing);
        }

        const sendsByWorkstream = dictionary(st.sendsByWorkstream);
        if (st.sendsByWorkstream[input.from]) {
          sendsByWorkstream[trimmedTo] = mergeWorkstreamReceipts(
            st.sendsByWorkstream[trimmedTo] ?? [],
            st.sendsByWorkstream[input.from]!,
          );
          delete sendsByWorkstream[input.from];
        }

        return {
          briefs: nextBriefs,
          goals: nextGoals,
          briefMissing,
          sendsByWorkstream,
          pendingRename: null,
        };
      });
      appAtomRegistry.update(workstreamComposerDraftsAtom, (current) => {
        if (current[input.from] === undefined) return current;
        const next = dictionary<WorkstreamComposerDraft>(current);
        if (!input.merge || next[trimmedTo] === undefined) {
          next[trimmedTo] = current[input.from]!;
        }
        delete next[input.from];
        return next;
      });
    } else {
      updateWorkstreamStore({
        pendingRename: {
          from: input.from,
          to: trimmedTo,
          merge: input.merge,
          operationId,
          authority,
          threads,
          missing: result.missing,
          recordError: result.recordError,
        },
      });
    }
    return { ...result, invalidName: false as const };
  };
}

export function useWorkstreamBriefRefresh() {
  const writeBrief = useAtomCommand(workstreamCommands.briefWrite, { reportFailure: false });
  return async (workstream: Workstream, force = false) => {
    if (!isWorkstreamsEnabled() || workstream.section === "settled") return false;
    const store = appAtomRegistry.get(workstreamStoreAtom);
    const organizer = store.organizer;
    if (!organizer || store.organizerStatus?.state !== "ready") return false;
    const existingBrief = store.briefs[workstream.name] ?? null;
    if (!existingBrief && store.briefMissing.get(workstream.name) !== organizer) return false;
    if (!force && Date.now() - (store.briefAttempts.get(workstream.name) ?? 0) < 600_000) {
      return false;
    }
    updateWorkstreamStore((s) => ({
      briefAttempts: new Map(s.briefAttempts).set(workstream.name, Date.now()),
    }));
    const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
    const connected = [...presentations.entries()]
      .filter(([, p]) => p.connection.phase === "connected")
      .map(([id]) => id);
    const newest = [...workstream.threads]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 12);
    const ctx = briefContext(newest, store.digests, connected);
    const response = await writeBrief({
      environmentId: organizer,
      input: {
        name: workstream.name,
        refresh: force,
        activity: coveredActivity(workstream.threads, workstream.prs, workstream.lanes),
        digests: ctx.digests,
        prs: workstream.prs,
        unavailable: ctx.unavailable,
      },
    });
    updateWorkstreamStore((st) =>
      briefWriteState(workstream.name, response._tag === "Success" ? response.value : null, st),
    );
    return response._tag === "Success";
  };
}

export function useWorkstreamSends() {
  const readSends = useAtomCommand(workstreamCommands.sends, { reportFailure: false });
  const seqRef = useRef(0);
  return async (workstreamName: string, machine: EnvironmentId | null) => {
    if (!machine) return;
    const seq = ++seqRef.current;
    const r = await readSends({ environmentId: machine, input: { name: workstreamName } });
    if (seq !== seqRef.current || r._tag !== "Success") return;
    const prior = appAtomRegistry.get(workstreamStoreAtom).sendsByWorkstream[workstreamName] ?? [];
    const merged = mergeWorkstreamReceipts(prior, r.value);
    if (merged === prior) return;
    updateWorkstreamStore((st) => ({
      sendsByWorkstream: dictionary(st.sendsByWorkstream, {
        [workstreamName]: merged,
      }),
    }));
  };
}

export function useWorkstreamSend() {
  const gt = useGT();
  const data = useWorkstreams();
  const snapshotCmd = useAtomCommand(workstreamCommands.snapshot, { reportFailure: false });
  const sendCmd = useAtomCommand(workstreamCommands.send, { reportFailure: false });
  const openScratchCmd = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });

  return async (input: {
    readonly workstream: Workstream;
    readonly machine: EnvironmentId;
    readonly target: WorkstreamSendTarget;
    readonly text: string;
    readonly sendId?: string;
    readonly linkedIds?: ReadonlySet<EnvironmentId>;
  }) => {
    const { workstream: w, machine, target, text } = input;
    const store = appAtomRegistry.get(workstreamStoreAtom);
    const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
    const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
    const prefs = appAtomRegistry.get(mobilePreferencesAtom);
    const followUpBehavior =
      AsyncResult.isSuccess(prefs) && prefs.value.followUpBehavior === "queue" ? "queue" : "steer";

    const linkedIds = input.linkedIds ?? new Set<EnvironmentId>();
    const members = buildWorkstreamSnapshotMembers({
      workstream: w,
      machine,
      shells: data.shells,
      digests: store.digests,
      machineLabel: (id) => presentations.get(id)?.entry.target.label ?? id,
      isConnected: (id) => presentations.get(id)?.connection.phase === "connected",
      linkedIds,
    });

    const goal = workstreamGoal(store.goals, store.briefs, w.name) ?? "";
    const snapshotResult = await snapshotCmd({
      environmentId: machine,
      input: {
        name: w.name,
        ...(w.lead && w.lead.environmentId === machine ? { leadThreadId: w.lead.threadId } : {}),
        goal,
        members,
        prs: snapshotPrs(w.lanes),
      },
    });
    if (snapshotResult._tag !== "Success") {
      return {
        ok: false as const,
        error: gt`Could not reach the Mac to sync workstream context.`,
      };
    }

    const mainProjectId = resolveWorkstreamMainProjectId({
      machine,
      workstream: w,
      shells: data.shells,
      projects,
    });
    let scratchProjectId = projects.find((p) => p.environmentId === machine && p.isScratch)?.id;
    if (!scratchProjectId && (target.type !== "thread" || mainProjectId === null)) {
      const opened = await openScratchCmd({ environmentId: machine, input: {} });
      if (opened._tag === "Success") scratchProjectId = opened.value.id;
    }
    const projectId = mainProjectId ?? scratchProjectId;

    const latestMemberShell = [...w.threads]
      .filter((t) => !t.scheduled && t.environmentId === machine)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((t) =>
        data.shells.find((s) => s.environmentId === t.environmentId && s.id === t.threadId),
      )
      .find((s) => s !== undefined);
    const leadShell = w.lead
      ? data.shells.find(
          (s) => s.environmentId === w.lead!.environmentId && s.id === w.lead!.threadId,
        )
      : undefined;
    const modelSelection =
      target.type === "thread"
        ? undefined
        : (latestMemberShell?.modelSelection ??
          leadShell?.modelSelection ??
          data.shells.find((s) => s.environmentId === machine && !s.archivedAt)?.modelSelection);

    const sendId = input.sendId ?? uuidv4();
    const response = await sendCmd({
      environmentId: machine,
      input: {
        name: w.name,
        sendId,
        target,
        message: { text, attachments: [] },
        ...(modelSelection ? { modelSelection } : {}),
        ...(target.type === "thread" ? {} : { runtimeMode: "full-access" as const }),
        followUpBehavior,
        ...(projectId ? { projectId } : {}),
        ...(scratchProjectId ? { scratchProjectId } : {}),
      },
    });
    if (response._tag !== "Success") {
      return { ok: false as const, error: gt`Could not reach the Mac to send this message.` };
    }
    const receipt = response.value;
    updateWorkstreamStore((st) => ({
      sendsByWorkstream: dictionary(st.sendsByWorkstream, {
        [w.name]: mergeWorkstreamReceipts(st.sendsByWorkstream[w.name] ?? [], [receipt]),
      }),
    }));
    return { ok: true as const, receipt };
  };
}
