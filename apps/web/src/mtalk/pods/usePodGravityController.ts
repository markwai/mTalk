import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  buildPodBrief,
  computePodGravityLayout,
  podGravityThreadKey,
  podGravityTier,
  predictPodComposerRoute,
  type PodBriefData,
  type PodComposerRoutePrediction,
  type PodGravityLayout,
} from "@t3tools/client-runtime/mtalk/podGravity";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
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
  type ServerProvider,
  type ThreadGroup,
} from "@t3tools/contracts";
import { isPodOrchestratorThread } from "@t3tools/shared/mtalk/pods";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useState } from "react";

import { toastManager } from "../../components/ui/toast";
import { useComposerDraftStore, type ComposerThreadTarget } from "../../composerDraftStore";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useScratchProject } from "../../hooks/useScratchProject";
import { randomUUID } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { useProjects } from "../../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironmentProviders,
  useEnvironments,
} from "../../state/environments";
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
  readonly shouldInterceptSend: (prompt: string) => boolean;
  readonly resolveInterceptEnvironmentId: (prompt: string) => EnvironmentId | null;
  readonly handleInterceptSend: (message: PodRedirectSendMessage) => Promise<boolean>;
}

function resolveFallbackModelForEnvironment(
  environmentId: EnvironmentId,
  fallbackSelection: ModelSelection,
  serverConfigs: ReadonlyMap<EnvironmentId, { readonly settings: typeof DEFAULT_SERVER_SETTINGS }>,
  providersByEnv: ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>,
): ModelSelection {
  const settings = serverConfigs.get(environmentId)?.settings;
  if (settings?.defaultModelSelection) return settings.defaultModelSelection;
  const providers = providersByEnv.get(environmentId) ?? [];
  for (const provider of providers) {
    if (!provider.enabled || !provider.installed || provider.status === "disabled") continue;
    const first = provider.models.find((model) => !model.isLegacy);
    if (first) return { instanceId: provider.instanceId, model: first.slug };
  }
  return fallbackSelection;
}

export function usePodGravityController(input: {
  readonly enabled: boolean;
  readonly group: ThreadGroup | null;
  readonly orchestratorRef: ScopedThreadRef | null;
  readonly activeEnvironmentId: EnvironmentId;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly onFocusComposer: () => void;
}): PodGravityController | null {
  const gt = useGT();
  const navigate = useNavigate();
  const handleNewThread = useNewThreadHandler();
  const { openScratchProject } = useScratchProject();
  const threads = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const projects = useProjects();
  const connectedIds = useConnectedEnvironmentIds();
  const operableIds = useEnvironmentsWithScope(
    connectedIds.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const { environments } = useEnvironments();
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const providersByEnv = useEnvironmentProviders();
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const visitThread = useOrchestrationCommand(threadEnvironment.visit, { reportFailure: false });

  const groupId = input.enabled && input.group ? input.group.id : null;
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

  const selectedThreadKey = selectedState.groupId === groupId ? selectedState.key : null;
  const viewMode: PodHomeViewMode = viewModeState.groupId === groupId ? viewModeState.mode : "well";
  const ghostSpokes: ReadonlySet<number> =
    ghostState.groupId === groupId ? ghostState.spokes : new Set();
  const receipt = receiptState.groupId === groupId ? receiptState.receipt : null;

  const members: readonly EnvironmentThreadShell[] = groupId
    ? threads.filter(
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
    : [];

  const digestsByKey = usePodMemberDigests(members);
  const layout = computePodGravityLayout(members);
  const brief = buildPodBrief({
    groupName: input.group?.name ?? gt`Pod`,
    layout,
    digestsByKey,
  });

  const envLabelById = new Map<EnvironmentId, string>();
  for (const env of environments) {
    envLabelById.set(env.environmentId, env.entry.target.label);
  }

  if (!input.enabled || !input.group || !groupId) return null;
  const activeGroup = input.group;

  const selectThread = (key: string, focusComposer = false) => {
    setSelectedState({ groupId, key });
    if (focusComposer) input.onFocusComposer();
  };

  const clearSelection = () => {
    setSelectedState({ groupId, key: null });
  };

  const setViewMode = (mode: PodHomeViewMode) => {
    setViewModeState({ groupId, mode });
  };

  const dismissReceipt = () => {
    setReceiptState({ groupId, receipt: null });
  };

  const recordGhostForThread = (thread: EnvironmentThreadShell) => {
    if (podGravityTier(thread) !== "near") return;
    const node = layout.nodes.find((n) => n.key === podGravityThreadKey(thread));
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
    const ref = scopeThreadRef(member.environmentId, member.id);
    useUiStateStore.getState().markThreadVisited(`${member.environmentId}:${member.id}`, visitedAt);
    void visitThread({
      environmentId: member.environmentId,
      input: { threadId: member.id, visitedAt },
    });
    if (selectedThreadKey === podGravityThreadKey(member)) {
      clearSelection();
    }
    setReceiptState({
      groupId,
      receipt: { label: gt`Marked read: ${{ title: member.title }}`, targetRef: ref },
    });
  };

  const resolveNewMemberTargetProject = () => {
    const orderedMembers = members.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    for (const member of orderedMembers) {
      if (!operableIds.has(member.environmentId)) continue;
      const project = projects.find(
        (p) =>
          p.environmentId === member.environmentId && p.id === member.projectId && !p.isScratch,
      );
      if (project) return project;
    }
    const preferred = projects.find(
      (p) =>
        p.environmentId === input.activeEnvironmentId &&
        operableIds.has(p.environmentId) &&
        !p.isScratch &&
        p.archivedAt == null,
    );
    return preferred ?? null;
  };

  const startNewThreadInPod = () => {
    const targetProject = resolveNewMemberTargetProject() ?? projects[0];
    if (!targetProject) return;
    void handleNewThread(scopeProjectRef(targetProject.environmentId, targetProject.id), {
      group: activeGroup,
    });
  };

  const predictForPrompt = (prompt: string): PodComposerRoutePrediction =>
    predictPodComposerRoute({
      text: prompt,
      selectedThreadKey,
      members,
      digestsByKey,
    });

  const shouldInterceptSend = (prompt: string): boolean => {
    // Only intercept when we have a clear target child thread or new-thread route in Gravity Well mode.
    if (viewMode === "chat" && !selectedThreadKey) return false;
    const prediction = predictForPrompt(prompt);
    if (prediction.kind === "pod" || prediction.kind === "auto") {
      setViewModeState({ groupId, mode: "chat" });
      return false;
    }
    return true;
  };

  const resolveInterceptEnvironmentId = (prompt: string): EnvironmentId | null => {
    const prediction = predictForPrompt(prompt);
    if (prediction.kind === "thread") return prediction.thread.environmentId;
    if (prediction.kind === "new") {
      return resolveNewMemberTargetProject()?.environmentId ?? input.activeEnvironmentId;
    }
    return null;
  };

  const handleInterceptSend = async (message: PodRedirectSendMessage): Promise<boolean> => {
    const prediction = predictForPrompt(message.composerText || message.text);
    if (prediction.kind === "thread") {
      const target = prediction.thread;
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
      const hostLabel = envLabelById.get(target.environmentId);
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
    }

    if (prediction.kind === "new") {
      const targetProject = resolveNewMemberTargetProject();
      const targetEnvId = targetProject?.environmentId ?? input.activeEnvironmentId;
      if (!operableIds.has(targetEnvId)) {
        toastManager.add({
          type: "error",
          title: gt`Cannot start new thread in Pod`,
          description: gt`No operable machine is connected.`,
        });
        return false;
      }
      let projectId = targetProject?.id ?? null;
      if (!projectId) {
        const scratch = await openScratchProject(targetEnvId, gt`Could not start new Pod thread`);
        if (!scratch) return false;
        projectId = scratch.id;
      }
      const newId = ThreadId.make(randomUUID());
      const modelSelection =
        targetEnvId === input.activeEnvironmentId
          ? message.modelSelection
          : resolveFallbackModelForEnvironment(
              targetEnvId,
              message.modelSelection,
              serverConfigs,
              providersByEnv,
            );
      const settings = serverConfigs.get(targetEnvId)?.settings ?? DEFAULT_SERVER_SETTINGS;
      const result = await startTurn({
        environmentId: targetEnvId,
        input: {
          commandId: CommandId.make(randomUUID()),
          threadId: newId,
          creationSource: "web",
          runtimeMode:
            targetEnvId === input.activeEnvironmentId
              ? message.runtimeMode
              : settings.defaultRuntimeMode,
          interactionMode: "default",
          modelSelection,
          bootstrap: {
            createThread: {
              projectId,
              title: message.composerText.trim().slice(0, 60) || activeGroup.name,
              modelSelection,
              runtimeMode:
                targetEnvId === input.activeEnvironmentId
                  ? message.runtimeMode
                  : settings.defaultRuntimeMode,
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdAt: new Date().toISOString(),
              group: activeGroup,
            },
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
    }

    return false;
  };

  return {
    group: activeGroup,
    members,
    layout,
    brief,
    digestsByKey,
    envLabelById,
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
    shouldInterceptSend,
    resolveInterceptEnvironmentId,
    handleInterceptSend,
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
