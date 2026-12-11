import { briefContext, briefWriteState } from "@t3tools/client-runtime/mtalk/workstreamEngine";
import {
  dictionary,
  snapshotMember,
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

import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { orchestrationEnvironment } from "../../state/orchestration";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { environmentSession, sessionHasScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  isWorkstreamsEnabled,
  updateWorkstreamStore,
  useWorkstreams,
  workstreamCommands,
  workstreamStoreAtom,
} from "./state";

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
  const rename = useAtomCommand(workstreamCommands.rename, { reportFailure: false });
  return async (
    threads: readonly Pick<WorkstreamThread, "environmentId" | "threadId" | "tags">[],
    input: { from: string; to: string; merge: boolean },
  ) => {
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
    const organizer = appAtomRegistry.get(workstreamStoreAtom).organizer;
    const result = await renameWorkstreamThreads(threads, input, {
      organizer,
      machines,
      move: (items, targetName) => move(items, targetName),
      rename: (id, body) => rename({ environmentId: id, input: body }),
    });
    if (result.missing.length === 0 && !result.recordError) {
      updateWorkstreamStore((st) => {
        const nextBriefs = dictionary(st.briefs);
        const nextGoals = dictionary(st.goals);
        if (!input.merge && st.briefs[input.from] !== undefined) {
          nextBriefs[input.to] = st.briefs[input.from] ?? null;
          delete nextBriefs[input.from];
        }
        if (!input.merge && st.goals[input.from] !== undefined) {
          nextGoals[input.to] = st.goals[input.from] ?? null;
          delete nextGoals[input.from];
        }
        return { briefs: nextBriefs, goals: nextGoals };
      });
    }
    return result;
  };
}

export function useWorkstreamBriefRefresh() {
  const writeBrief = useAtomCommand(workstreamCommands.briefWrite, { reportFailure: false });
  return async (workstream: Workstream, force = false) => {
    const store = appAtomRegistry.get(workstreamStoreAtom);
    const organizer = store.organizer;
    if (!organizer || store.organizerStatus?.state !== "ready") return false;
    const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
    const connected = [...presentations.entries()]
      .filter(([, p]) => p.connection.phase === "connected")
      .map(([id]) => id);
    const ctx = briefContext(workstream.threads, store.digests, connected);
    const prs = workstream.threads.flatMap((t) => t.pullRequests);
    const response = await writeBrief({
      environmentId: organizer,
      input: {
        name: workstream.name,
        refresh: force,
        activity: coveredActivity(workstream.threads, prs, workstream.lanes),
        digests: ctx.digests,
        prs,
        unavailable: ctx.unavailable,
      },
    });
    updateWorkstreamStore((st) =>
      briefWriteState(workstream.name, response._tag === "Success" ? response.value : null, st),
    );
    return response._tag === "Success";
  };
}

export function useWorkstreamSends(workstream: Workstream | null) {
  const readSends = useAtomCommand(workstreamCommands.sends, { reportFailure: false });
  return async (machine: EnvironmentId | null) => {
    if (!workstream || !machine) return;
    const r = await readSends({ environmentId: machine, input: { name: workstream.name } });
    if (r._tag === "Success") {
      updateWorkstreamStore((st) => ({
        sendsByWorkstream: dictionary(st.sendsByWorkstream, {
          [workstream.name]: r.value,
        }),
      }));
    }
  };
}

export function useWorkstreamSend() {
  const gt = useGT();
  const data = useWorkstreams();
  const snapshotCmd = useAtomCommand(workstreamCommands.snapshot, { reportFailure: false });
  const sendCmd = useAtomCommand(workstreamCommands.send, { reportFailure: false });

  return async (input: {
    readonly workstream: Workstream;
    readonly machine: EnvironmentId;
    readonly target: WorkstreamSendTarget;
    readonly text: string;
    readonly sendId?: string;
  }) => {
    const { workstream: w, machine, target, text } = input;
    const store = appAtomRegistry.get(workstreamStoreAtom);
    const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
    const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
    const prefs = appAtomRegistry.get(mobilePreferencesAtom);
    const followUpBehavior =
      AsyncResult.isSuccess(prefs) && prefs.value.followUpBehavior === "queue" ? "queue" : "steer";

    const machineLabel = (id: EnvironmentId) => presentations.get(id)?.entry.target.label ?? id;
    const isReachable = (id: EnvironmentId) =>
      presentations.get(id)?.connection.phase === "connected" &&
      sessionHasScope(
        appAtomRegistry.get(environmentSession.sessionStateAtom(id)),
        AuthOrchestrationOperateScope,
      );

    const members = w.threads
      .filter((t) => !t.scheduled)
      .map((t) => {
        const shell = data.shells.find(
          (s) => s.environmentId === t.environmentId && s.id === t.threadId,
        );
        return snapshotMember(t, {
          digest: store.digests.find((d) => threadKey(d) === threadKey(t)),
          projectId: shell?.projectId ?? null,
          machine: machineLabel(t.environmentId),
          reachable: isReachable(t.environmentId),
        });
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

    const latestMemberShell = w.threads
      .filter((t) => !t.scheduled && t.environmentId === machine)
      .map((t) =>
        data.shells.find((s) => s.environmentId === t.environmentId && s.id === t.threadId),
      )
      .find((s) => s !== undefined);
    const fallbackProject =
      projects.find((p) => p.environmentId === machine && p.id === latestMemberShell?.projectId) ??
      projects.find((p) => p.environmentId === machine && !p.isScratch) ??
      projects.find((p) => p.environmentId === machine);
    const scratchProject = projects.find((p) => p.environmentId === machine && p.isScratch);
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
        ...(fallbackProject ? { projectId: fallbackProject.id } : {}),
        ...(scratchProject ? { scratchProjectId: scratchProject.id } : {}),
      },
    });
    if (response._tag !== "Success") {
      return { ok: false as const, error: gt`Could not reach the Mac to send this message.` };
    }
    const receipt = response.value;
    updateWorkstreamStore((st) => {
      const prior = st.sendsByWorkstream[w.name] ?? [];
      const next = [receipt, ...prior.filter((r) => r.sendId !== receipt.sendId)].slice(0, 20);
      return {
        sendsByWorkstream: dictionary<readonly (typeof receipt)[]>(st.sendsByWorkstream, {
          [w.name]: next,
        }),
      };
    });
    return { ok: true as const, receipt };
  };
}
