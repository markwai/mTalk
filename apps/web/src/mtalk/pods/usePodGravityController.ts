import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isMtalkAppProject } from "@t3tools/client-runtime/mtalk/app";
import {
  buildPodBrief,
  computePodGravityLayout,
  podGravityTier,
  podMemberKey,
  predictPodComposerRoute,
  type PodBriefData,
  type PodComposerRoutePrediction,
  type PodGravityLayout,
} from "@t3tools/client-runtime/mtalk/podGravity";
import { resolvePodFallbackModel } from "@t3tools/client-runtime/mtalk/pods";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  ThreadId,
  type ChatAttachment,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationMessageContext,
  type PodThreadDigest,
  type RuntimeMode,
  type ScopedThreadRef,
  type ServerConfig,
  type ServerProvider,
  type ThreadGroup,
} from "@t3tools/contracts";
import { isPodOrchestratorThread } from "@t3tools/shared/mtalk/pods";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { toastManager } from "../../components/ui/toast";
import { useComposerDraftStore, type ComposerThreadTarget } from "../../composerDraftStore";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useScratchProject } from "../../hooks/useScratchProject";
import { randomUUID } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { environmentProjects } from "../../state/projects";
import { environmentPresentations, environmentSummaries } from "../../state/presentation";
import { environmentServerConfigsAtom } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useUiStateStore } from "../../uiStateStore";
import { usePodMemberDigests } from "./usePodMemberDigests";

export type PodHomeViewMode = "well" | "chat";

export interface PodRouteReceipt {
  readonly label: string;
  readonly targetRef: ScopedThreadRef;
}

export interface PodRedirectSendMessage {
  readonly text: string;
  readonly attachments: readonly ChatAttachment[];
  readonly context?: OrchestrationMessageContext;
  readonly modelSelection: ModelSelection;
  readonly composerText: string;
  readonly runtimeMode: RuntimeMode;
}

export interface PodResolvedRedirect {
  readonly environmentId: EnvironmentId;
  readonly allowUnavailableLocalProvider?: boolean;
  readonly send: (message: PodRedirectSendMessage) => Promise<boolean>;
}

export interface PodGravityController {
  readonly group: ThreadGroup;
  readonly members: readonly EnvironmentThreadShell[];
  readonly layout: PodGravityLayout;
  readonly brief: PodBriefData;
  readonly digestsByKey: ReadonlyMap<string, PodThreadDigest>;
  readonly envLabelById: ReadonlyMap<EnvironmentId, string>;
  readonly selectedThreadKey: string | null;
  readonly viewMode: PodHomeViewMode;
  readonly setViewMode: (mode: PodHomeViewMode) => void;
  readonly ghostSpokes: ReadonlySet<number>;
  readonly receipt: PodRouteReceipt | null;
  readonly dismissReceipt: () => void;
  readonly selectThread: (key: string, focusComposer?: boolean) => void;
  readonly clearSelection: () => void;
  readonly openMember: (
    member: EnvironmentThreadShell,
    options?: { readonly inMain?: boolean },
  ) => void;
  readonly markMemberRead: (member: EnvironmentThreadShell) => void;
  readonly startNewThreadInPod: () => void;
  readonly predictForPrompt: (prompt: string) => PodComposerRoutePrediction;
  readonly resolveRedirectSend: (prompt: string) => PodResolvedRedirect | null;
  readonly onBeforeNativeSend: () => void;
}

const EMPTY_SHELLS_ATOM = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]);
const EMPTY_PROJECTS_ATOM = Atom.make<ReadonlyArray<EnvironmentProject>>([]);
const EMPTY_ENV_IDS_ATOM = Atom.make<ReadonlyArray<EnvironmentId>>([]);
const EMPTY_CONFIGS_ATOM = Atom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(new Map());
const EMPTY_PROVIDERS_ATOM = Atom.make<ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>>(
  new Map(),
);
const EMPTY_MEMBERS: readonly EnvironmentThreadShell[] = [];
const EMPTY_VISITED_BY_KEY: Readonly<Record<string, string>> = {};

export function usePodGravityController(input: {
  readonly enabled: boolean;
  readonly group: ThreadGroup | null;
  readonly orchestratorRef: ScopedThreadRef | null;
  readonly activeEnvironmentId: EnvironmentId;
  readonly envLabelById: ReadonlyMap<EnvironmentId, string>;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly onFocusComposer: () => void;
}): PodGravityController | null {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const handleNewThread = useNewThreadHandler();
  const { openScratchProject } = useScratchProject();

  // Only subscribe to global shell/project/config atoms on Pod orchestrator views so normal
  // ChatView instances pay zero subscription overhead.
  const active = input.enabled && input.group !== null;
  const threads = useAtomValue(
    active ? environmentThreadShells.quietThreadShellsAtom : EMPTY_SHELLS_ATOM,
  );
  const projects = useAtomValue(active ? environmentProjects.projectsAtom : EMPTY_PROJECTS_ATOM);
  const connectedIds = useAtomValue(
    active ? environmentSummaries.connectedEnvironmentIdsAtom : EMPTY_ENV_IDS_ATOM,
  );
  const operableIds = useEnvironmentsWithScope(
    active ? connectedIds.map((environmentId) => ({ environmentId })) : [],
    AuthOrchestrationOperateScope,
  );
  const serverConfigs = useAtomValue(active ? environmentServerConfigsAtom : EMPTY_CONFIGS_ATOM);
  const providersByEnv = useAtomValue(
    active ? environmentPresentations.providersByEnvironmentAtom : EMPTY_PROVIDERS_ATOM,
  );

  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const visitThread = useOrchestrationCommand(threadEnvironment.visit, { reportFailure: false });

  const groupId = active && input.group ? input.group.id : null;
  const [selectedState, setSelectedState] = useState<{
    readonly groupId: string | null;
    readonly key: string | null;
  }>({ groupId: null, key: null });
  const [viewModeState, setViewModeState] = useState<{
    readonly groupId: string | null;
    readonly mode: PodHomeViewMode;
  }>({ groupId: null, mode: "well" });
  const [ghostState, setGhostState] = useState<{
    readonly groupId: string | null;
    readonly spokes: ReadonlySet<number>;
  }>({ groupId: null, spokes: new Set() });
  const [receiptState, setReceiptState] = useState<{
    readonly groupId: string | null;
    readonly receipt: PodRouteReceipt | null;
  }>({ groupId: null, receipt: null });
  const [visitedState, setVisitedState] = useState<{
    readonly groupId: string | null;
    readonly byKey: Readonly<Record<string, string>>;
  }>({ groupId: null, byKey: EMPTY_VISITED_BY_KEY });

  const rawSelectedThreadKey = selectedState.groupId === groupId ? selectedState.key : null;
  const viewMode: PodHomeViewMode = viewModeState.groupId === groupId ? viewModeState.mode : "well";
  const ghostSpokes: ReadonlySet<number> =
    ghostState.groupId === groupId ? ghostState.spokes : new Set();
  const receipt = receiptState.groupId === groupId ? receiptState.receipt : null;
  const optimisticVisitedByKey =
    visitedState.groupId === groupId ? visitedState.byKey : EMPTY_VISITED_BY_KEY;

  const members: readonly EnvironmentThreadShell[] = groupId
    ? threads
        .filter(
          (thread) =>
            thread.archivedAt === null &&
            thread.group?.id === groupId &&
            !isPodOrchestratorThread(thread) &&
            !(
              input.orchestratorRef &&
              thread.environmentId === input.orchestratorRef.environmentId &&
              thread.id === input.orchestratorRef.threadId
            ),
        )
        .map((thread) => {
          const optimisticVisited = optimisticVisitedByKey[podMemberKey(thread)];
          if (
            !optimisticVisited ||
            (thread.lastVisitedAt != null && thread.lastVisitedAt >= optimisticVisited)
          ) {
            return thread;
          }
          return { ...thread, lastVisitedAt: optimisticVisited };
        })
    : EMPTY_MEMBERS;

  const digestsByKey = usePodMemberDigests(members, connectedIds);

  if (!active || !input.group || !groupId) return null;
  const activeGroup = input.group;

  const layout = computePodGravityLayout(members);
  const selectedThreadKey =
    rawSelectedThreadKey && layout.nodes.some((node) => node.key === rawSelectedThreadKey)
      ? rawSelectedThreadKey
      : null;
  const brief = buildPodBrief({
    groupName: activeGroup.name,
    layout,
    digestsByKey,
    resolve: messages,
  });

  const selectThread = (key: string, focusComposer = false) => {
    setSelectedState({ groupId, key });
    if (focusComposer) input.onFocusComposer();
  };

  const clearSelection = () => {
    setSelectedState({ groupId, key: null });
  };

  const setViewMode = (mode: PodHomeViewMode) => {
    setViewModeState({ groupId, mode });
    if (mode === "chat") {
      setSelectedState({ groupId, key: null });
    }
  };

  const dismissReceipt = () => {
    setReceiptState({ groupId, receipt: null });
  };

  const recordGhostForThread = (thread: EnvironmentThreadShell) => {
    if (podGravityTier(thread) !== "near") return;
    const node = layout.nodes.find((n) => n.key === podMemberKey(thread));
    if (!node) return;
    setGhostState((prev) => {
      const next = new Set(prev.groupId === groupId ? prev.spokes : []);
      next.add(node.spokeIndex);
      return { groupId, spokes: next };
    });
  };

  const openMember = (member: EnvironmentThreadShell, options?: { readonly inMain?: boolean }) => {
    const inMain = options?.inMain === true || !input.orchestratorRef;
    if (inMain) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(member.environmentId, member.id)),
      });
      return;
    }
    const store = useRightPanelStore.getState();
    if (member.environmentId === input.orchestratorRef.environmentId) {
      store.openThread(input.orchestratorRef, member.id);
    } else {
      store.openLinkedThread(input.orchestratorRef, {
        viaEnvironmentId: input.orchestratorRef.environmentId,
        environmentId: member.environmentId,
        threadId: member.id,
        title: member.title,
        label: member.title,
      });
    }
  };

  const markMemberRead = (member: EnvironmentThreadShell) => {
    const visitedAt = new Date().toISOString();
    const memberKey = podMemberKey(member);
    const ref = scopeThreadRef(member.environmentId, member.id);
    void visitThread({
      environmentId: member.environmentId,
      input: { threadId: member.id, visitedAt },
    }).then((result) => {
      if (result._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt`Could not mark thread read`,
        });
        return;
      }
      useUiStateStore.getState().markThreadVisited(memberKey, visitedAt);
      setVisitedState((prev) => ({
        groupId,
        byKey: {
          ...(prev.groupId === groupId ? prev.byKey : EMPTY_VISITED_BY_KEY),
          [memberKey]: visitedAt,
        },
      }));
      setSelectedState((prev) =>
        prev.groupId === groupId && prev.key === memberKey ? { groupId, key: null } : prev,
      );
      setReceiptState({
        groupId,
        receipt: { label: gt`Marked read: ${{ title: member.title }}`, targetRef: ref },
      });
    });
  };

  const connectedSet = new Set(connectedIds);
  const isOperableProject = (project: EnvironmentProject): boolean =>
    connectedSet.has(project.environmentId) &&
    operableIds.has(project.environmentId) &&
    project.archivedAt == null &&
    !project.isScratch &&
    !isMtalkAppProject(project);

  const resolveNewMemberTargetProject = (): EnvironmentProject | null => {
    const orderedMembers = members.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    for (const member of orderedMembers) {
      const project = projects.find(
        (p) =>
          p.environmentId === member.environmentId &&
          p.id === member.projectId &&
          isOperableProject(p),
      );
      if (project) return project;
    }
    return (
      projects.find((p) => p.environmentId === input.activeEnvironmentId && isOperableProject(p)) ??
      projects.find(isOperableProject) ??
      null
    );
  };

  const startNewThreadInPod = () => {
    const targetProject = resolveNewMemberTargetProject();
    if (targetProject) {
      void handleNewThread(scopeProjectRef(targetProject.environmentId, targetProject.id), {
        group: activeGroup,
      });
      return;
    }
    if (!operableIds.has(input.activeEnvironmentId)) {
      toastManager.add({
        type: "error",
        title: gt`No operable machine connected`,
      });
      return;
    }
    void openScratchProject(input.activeEnvironmentId, gt`Could not open Pod workspace`).then(
      (scratch) => {
        if (!scratch) return;
        void handleNewThread(scopeProjectRef(input.activeEnvironmentId, scratch.id), {
          group: activeGroup,
        });
      },
    );
  };

  const predictForPrompt = (prompt: string): PodComposerRoutePrediction => {
    if (viewMode === "chat" && !selectedThreadKey) {
      return { kind: "pod" };
    }
    return predictPodComposerRoute({
      text: prompt,
      selectedThreadKey,
      members,
      digestsByKey,
    });
  };

  const resolveRedirectSend = (prompt: string): PodResolvedRedirect | null => {
    const prediction = predictForPrompt(prompt);
    if (prediction.kind === "pod" || prediction.kind === "auto") return null;

    if (prediction.kind === "thread") {
      const target = prediction.thread;
      return {
        environmentId: target.environmentId,
        allowUnavailableLocalProvider: true,
        send: async (message) => {
          if (!operableIds.has(target.environmentId)) {
            toastManager.add({
              type: "error",
              title: gt`Cannot send to ${{ title: target.title }}`,
              description: gt`You do not have operate access on that machine.`,
            });
            return false;
          }
          const result = await startTurn({
            environmentId: target.environmentId,
            input: {
              commandId: CommandId.make(randomUUID()),
              threadId: target.id,
              creationSource: "web",
              runtimeMode: target.runtimeMode,
              interactionMode: target.interactionMode,
              modelSelection: target.modelSelection,
              message: {
                messageId: MessageId.make(randomUUID()),
                role: "user",
                text: message.text,
                attachments: [...message.attachments],
                ...(message.context ? { context: message.context } : {}),
              },
            },
          });
          if (result._tag !== "Success") {
            toastManager.add({
              type: "error",
              title: gt`Could not send to ${{ title: target.title }}`,
            });
            return false;
          }
          recordGhostForThread(target);
          clearSelection();
          const hostLabel = input.envLabelById.get(target.environmentId);
          setReceiptState({
            groupId,
            receipt: {
              label: hostLabel
                ? gt`Sent to ${{ title: target.title }} [${{ host: hostLabel }}]`
                : gt`Sent to ${{ title: target.title }}`,
              targetRef: scopeThreadRef(target.environmentId, target.id),
            },
          });
          return true;
        },
      };
    }

    // prediction.kind === "new"
    const targetProject = resolveNewMemberTargetProject();
    const targetEnvId = targetProject?.environmentId ?? input.activeEnvironmentId;
    return {
      environmentId: targetEnvId,
      allowUnavailableLocalProvider: targetEnvId !== input.activeEnvironmentId,
      send: async (message) => {
        if (!operableIds.has(targetEnvId)) {
          toastManager.add({
            type: "error",
            title: gt`Cannot start new thread in Pod`,
            description: gt`No operable machine is connected.`,
          });
          return false;
        }
        let projectId = targetProject?.id ?? null;
        let projectCwd = targetProject?.workspaceRoot ?? null;
        if (!projectId) {
          const scratch = await openScratchProject(targetEnvId, gt`Could not start new Pod thread`);
          if (!scratch) return false;
          projectId = scratch.id;
          projectCwd = scratch.workspaceRoot;
        }
        const newId = ThreadId.make(randomUUID());
        const settings = serverConfigs.get(targetEnvId)?.settings ?? DEFAULT_SERVER_SETTINGS;
        const modelSelection =
          targetEnvId === input.activeEnvironmentId
            ? message.modelSelection
            : (resolvePodFallbackModel(
                settings,
                providersByEnv.get(targetEnvId) ?? [],
                message.modelSelection,
              ) ?? message.modelSelection);
        const title = deriveThreadTitleSeed(
          { text: message.composerText || message.text, attachments: message.attachments },
          messages,
        );
        const useWorktree =
          targetProject !== null &&
          projectCwd !== null &&
          settings.defaultThreadEnvMode === "worktree";
        const effectiveRuntimeMode =
          targetEnvId === input.activeEnvironmentId
            ? message.runtimeMode
            : settings.defaultRuntimeMode;
        const result = await startTurn({
          environmentId: targetEnvId,
          input: {
            commandId: CommandId.make(randomUUID()),
            threadId: newId,
            creationSource: "web",
            runtimeMode: effectiveRuntimeMode,
            interactionMode: "default",
            modelSelection,
            titleSeed: title,
            bootstrap: {
              createThread: {
                projectId,
                title,
                modelSelection,
                runtimeMode: effectiveRuntimeMode,
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                createdAt: new Date().toISOString(),
                group: activeGroup,
              },
              ...(useWorktree && projectCwd
                ? {
                    prepareWorktree: {
                      projectCwd,
                      baseBranch: "HEAD",
                    },
                    runSetupScript: true,
                  }
                : {}),
            },
            message: {
              messageId: MessageId.make(randomUUID()),
              role: "user",
              text: message.text,
              attachments: [...message.attachments],
              ...(message.context ? { context: message.context } : {}),
            },
          },
        });
        if (result._tag !== "Success") {
          toastManager.add({
            type: "error",
            title: gt`Could not start new thread in Pod`,
          });
          return false;
        }
        clearSelection();
        setReceiptState({
          groupId,
          receipt: {
            label: gt`Started new thread in ${{ pod: activeGroup.name }}`,
            targetRef: scopeThreadRef(targetEnvId, newId),
          },
        });
        return true;
      },
    };
  };

  const onBeforeNativeSend = () => {
    setViewModeState({ groupId, mode: "chat" });
    setSelectedState({ groupId, key: null });
  };

  return {
    group: activeGroup,
    members,
    layout,
    brief,
    digestsByKey,
    envLabelById: input.envLabelById,
    selectedThreadKey,
    viewMode,
    setViewMode,
    ghostSpokes,
    receipt,
    dismissReceipt,
    selectThread,
    clearSelection,
    openMember,
    markMemberRead,
    startNewThreadInPod,
    predictForPrompt,
    resolveRedirectSend,
    onBeforeNativeSend,
  };
}

export function usePodLiveRoutePrediction(
  controller: PodGravityController,
  composerDraftTarget: ComposerThreadTarget,
): PodComposerRoutePrediction {
  const prompt = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.prompt ?? "",
  );
  return controller.predictForPrompt(prompt);
}
