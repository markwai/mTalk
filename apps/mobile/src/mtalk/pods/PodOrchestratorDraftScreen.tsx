import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  buildPodBrief,
  buildPodThreadBrief,
  computePodGravityLayout,
  podGravityShortTitle,
  predictPodComposerRoute,
  type PodGravityNode,
} from "@t3tools/client-runtime/mtalk/podGravity";
import { pickPodOrchestratorEnvironment } from "@t3tools/client-runtime/mtalk/pods";
import {
  runAtomCommand,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  ThreadId,
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type ModelSelection,
  type PodThreadDigest,
  type ServerSettings,
  type ThreadGroup,
} from "@t3tools/contracts";
import {
  findPodOrchestrator,
  isPodOrchestratorThread,
  podOrchestratorThreadId,
  podThreadKey,
} from "@t3tools/shared/mtalk/pods";
import type { StaticScreenProps } from "@react-navigation/native";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import type { ComposerEditorHandle } from "../../components/ComposerEditor";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { connectionTone } from "../../features/connection/connectionTone";
import { runtimeConnectionErrorText } from "../../features/connection/environmentStatusText";
import { useWorkspaceBackNavigation } from "../../features/layout/workspace/useAndroidWorkspaceNavigation";
import { useSelectWorkspaceDetail } from "../../features/layout/workspace/useSelectWorkspaceDetail";
import { draftThreadShell } from "../../features/threads/draft-thread-shell";
import { ThreadScreenBinding, ThreadScreenFallback } from "../../features/threads/ThreadScreenHost";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { abortComposerDraftOperations } from "../../state/composerDraftOperations";
import { useEnvironmentServerConfig, useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import { environmentThreadShells } from "../../state/threads";
import { useComposerAttachmentActions } from "../../state/use-composer-attachment-actions";
import {
  clearComposerDraftContent,
  getComposerDraftSnapshot,
  removeComposerDraftAttachment,
  scheduleUnusedComposerAttachmentCleanup,
  setComposerDraftText,
  useComposerDraft,
} from "../../state/use-composer-drafts";
import {
  useRemoteConnections,
  useRemoteEnvironmentRuntime,
} from "../../state/use-remote-environment-registry";
import { PodNotificationCountBadge } from "./PodNotificationBadge";
import {
  connectedPodEnvironmentIdsAtom,
  operablePodEnvironmentIdsAtom,
  podCommands,
} from "./state";

const EMPTY_MOBILE_DIGESTS: ReadonlyMap<string, PodThreadDigest> = new Map();

export type PodOrchestratorDraftScreenProps = StaticScreenProps<{
  readonly groupId: string;
}>;

function resolveFallbackModel(
  targetEnvId: EnvironmentId,
  settings: ServerSettings,
): ModelSelection | null {
  if (settings.defaultModelSelection) return settings.defaultModelSelection;
  const providers = appAtomRegistry.get(serverEnvironment.providersValueAtom(targetEnvId)) ?? [];
  for (const provider of providers) {
    const first = provider.models.find((m) => !m.isLegacy);
    if (provider.enabled && provider.installed && first) {
      return { instanceId: provider.instanceId, model: first.slug };
    }
  }
  return null;
}

function MobilePodThreadCard({
  node,
  digest,
  hostLabel,
  selected,
  onSelect,
  onClear,
  onReplyHere,
  onOpen,
}: {
  readonly node: PodGravityNode;
  readonly digest: PodThreadDigest | undefined;
  readonly hostLabel: string | null;
  readonly selected: boolean;
  readonly onSelect: () => void;
  readonly onClear: () => void;
  readonly onReplyHere: () => void;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const brief = buildPodThreadBrief({ thread: node.thread, digest });
  const isNear = node.tier === "near";
  const isMid = node.tier === "mid";

  return (
    <Pressable
      onPress={onSelect}
      className={`rounded-2xl border p-3 ${
        selected
          ? "border-accent bg-surface"
          : isNear
            ? "border-destructive/40 bg-surface"
            : isMid
              ? "border-border bg-surface-subtle/80 opacity-85"
              : "border-border/70 bg-surface-subtle/50 opacity-75"
      }`}
    >
      <View className="flex-row items-center justify-between gap-2">
        <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
          <Text className="text-xs text-foreground-muted">#{node.spokeNumber}</Text>
          <Text className="min-w-0 flex-1 text-sm font-t3-medium text-foreground" numberOfLines={1}>
            {node.thread.title}
          </Text>
          {hostLabel ? (
            <View className="rounded bg-surface-subtle px-1.5 py-0.5">
              <Text className="text-[10px] font-t3-medium text-foreground-muted">{hostLabel}</Text>
            </View>
          ) : null}
        </View>
        <View className="flex-row items-center gap-1.5">
          {isNear ? <PodNotificationCountBadge count={1} /> : null}
          {selected ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Clear thread selection`}
              onPress={(event) => {
                event.stopPropagation();
                onClear();
              }}
              className="rounded-md bg-surface-subtle px-2 py-0.5"
            >
              <Text className="text-xs text-foreground-muted">×</Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {!selected ? (
        <Text className="mt-1 text-xs text-foreground-muted" numberOfLines={2}>
          {brief.latest}
        </Text>
      ) : (
        <View className="mt-2 gap-1.5">
          <View className="rounded-lg bg-screen px-2.5 py-1.5">
            <Text className="text-[10px] font-t3-medium uppercase text-foreground-muted">
              {gt`About`}
            </Text>
            <Text className="text-xs text-foreground">{brief.about}</Text>
          </View>
          <View className="rounded-lg bg-screen px-2.5 py-1.5">
            <Text className="text-[10px] font-t3-medium uppercase text-foreground-muted">
              {gt`Latest`}
            </Text>
            <Text className="text-xs text-foreground">{brief.latest}</Text>
            {brief.runningSubagents.slice(0, 2).map((sub) => (
              <Text key={sub.id} className="mt-0.5 text-[11px] text-foreground-muted">
                ↳ {sub.label}
              </Text>
            ))}
          </View>
          <View className="rounded-lg bg-screen px-2.5 py-1.5">
            <Text className="text-[10px] font-t3-medium uppercase text-foreground-muted">
              {gt`Next`}
            </Text>
            <Text className="text-xs text-foreground">{brief.next}</Text>
          </View>
          <View className="mt-1 flex-row items-center justify-between gap-2">
            <Pressable
              accessibilityRole="button"
              onPress={(event) => {
                event.stopPropagation();
                onReplyHere();
              }}
              className="rounded-lg bg-accent px-3 py-1.5"
            >
              <Text className="text-xs font-t3-medium text-foreground">{gt`Reply here ↓`}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={(event) => {
                event.stopPropagation();
                onOpen();
              }}
              className="rounded-lg border border-border px-3 py-1.5"
            >
              <Text className="text-xs font-t3-medium text-foreground-muted">{gt`Open ↗`}</Text>
            </Pressable>
          </View>
        </View>
      )}
    </Pressable>
  );
}

/**
 * Mobile Pod Home reusing Velo's standard `ThreadScreenBinding` composer (camera, files, voice
 * clips, slash commands, model picker) with the persistent Pod Brief, Near/Mid/Far Gravity Well
 * tiers, inline Contextual Thread Brief, and live Auto-Router.
 */
export function PodOrchestratorDraftScreen(props: PodOrchestratorDraftScreenProps) {
  const { groupId } = props.route.params;
  const gt = useGT();
  const m = useMessages();
  const goBack = useWorkspaceBackNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const threads = useAtomValue(environmentThreadShells.threadShellsAtom);
  const projects = useProjects();
  const { environments, presentationById } = useEnvironments();
  const connectedIds = useAtomValue(connectedPodEnvironmentIdsAtom);
  const operable = useAtomValue(operablePodEnvironmentIdsAtom);
  const { onReconnectEnvironment } = useRemoteConnections();

  const existing = findPodOrchestrator(threads, groupId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the live orchestrator thread immediately once created
  useEffect(() => {
    if (!existing) return;
    selectDetail({
      name: "Thread",
      params: {
        environmentId: String(existing.environmentId),
        threadId: String(existing.id),
      },
    });
  }, [existing, selectDetail]);

  const members = threads.filter(
    (t) => t.archivedAt === null && t.group?.id === groupId && !isPodOrchestratorThread(t),
  );
  const group: ThreadGroup | null = members[0]?.group ?? null;

  const primaryId = environments[0]?.environmentId ?? null;
  const targetEnvId = pickPodOrchestratorEnvironment({
    memberEnvironmentIds: members.map((member) => member.environmentId),
    operableEnvironmentIds: operable,
    primaryEnvironmentId: primaryId,
  });

  const serverConfig = useEnvironmentServerConfig(targetEnvId);
  const environmentRuntime = useRemoteEnvironmentRuntime(targetEnvId);
  const draftKey = `pod-home:${groupId}`;
  const draft = useComposerDraft(draftKey);
  const promptInputRef = useRef<ComposerEditorHandle | null>(null);
  const [selectedThreadKey, setSelectedThreadKey] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [receipt, setReceipt] = useState<string | null>(null);
  const [digestsByKey, setDigestsByKey] =
    useState<ReadonlyMap<string, PodThreadDigest>>(EMPTY_MOBILE_DIGESTS);
  const [draftCreatedAt] = useState(() => new Date().toISOString());

  const connectedSet = new Set(connectedIds);
  const digestSig = members
    .filter((member) => connectedSet.has(member.environmentId))
    .map((member) =>
      JSON.stringify([
        member.environmentId,
        member.id,
        member.latestRun?.runId ?? "",
        member.latestRun?.status ?? "",
        member.updatedAt,
      ]),
    )
    .slice()
    .sort()
    .join("\n");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes Pod member digests when member runs change
  useEffect(() => {
    if (!digestSig) return;
    let cancelled = false;
    const byEnv = new Map<EnvironmentId, ThreadId[]>();
    for (const line of digestSig.split("\n")) {
      const [environmentId, threadId] = JSON.parse(line) as [EnvironmentId, ThreadId];
      const list = byEnv.get(environmentId) ?? [];
      list.push(threadId);
      byEnv.set(environmentId, list);
    }
    void Promise.all(
      [...byEnv].map(async ([environmentId, threadIds]) => {
        const res = await runAtomCommand(
          appAtomRegistry,
          podCommands.digest,
          { environmentId, input: { threadIds } },
          { reportFailure: false },
        );
        return res._tag === "Success" ? res.value : [];
      }),
    ).then((batches) => {
      if (cancelled) return;
      const next = new Map<string, PodThreadDigest>();
      for (const batch of batches) {
        for (const digest of batch) {
          next.set(podThreadKey(digest), digest);
        }
      }
      setDigestsByKey(next);
    });
    return () => {
      cancelled = true;
    };
  }, [digestSig]);

  const activeDigestsByKey = digestSig ? digestsByKey : EMPTY_MOBILE_DIGESTS;

  const { onPickDraftMedia, onPickDraftFiles, onNativePasteImages, onNativePasteText } =
    useComposerAttachmentActions({
      draftKey,
      serverConfig,
      locked: submitting,
    });

  if (existing) return null;

  if (!group || !targetEnvId) {
    return (
      <ThreadScreenFallback header={<AppBar title={group?.name ?? gt`Pod`} onBack={goBack} />}>
        <View className="flex-1 items-center justify-center gap-2 px-6">
          <Text className="text-base font-t3-medium text-foreground">
            {group ? group.name : gt`Pod not found`}
          </Text>
          <Text className="text-center text-sm text-foreground-muted">
            {group
              ? gt`Connect an operable machine to open this Pod.`
              : gt`This Pod has no active threads right now.`}
          </Text>
        </View>
      </ThreadScreenFallback>
    );
  }

  const targetSettings =
    presentationById.get(targetEnvId)?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS;
  const fallbackModel = resolveFallbackModel(targetEnvId, targetSettings);
  const envLabel = presentationById.get(targetEnvId)?.entry.target.label ?? String(targetEnvId);
  const connectionState = environmentRuntime?.connectionState ?? "offline";
  const layout = computePodGravityLayout(members);
  const brief = buildPodBrief({ groupName: group.name, layout, digestsByKey: activeDigestsByKey });
  const prediction = predictPodComposerRoute({
    text: draft.text,
    selectedThreadKey,
    members,
    digestsByKey: activeDigestsByKey,
  });

  if (!fallbackModel) {
    return (
      <ThreadScreenFallback header={<AppBar title={group.name} onBack={goBack} />}>
        <View className="flex-1 items-center justify-center gap-2 px-6">
          <Text className="text-center text-sm text-foreground-muted">
            {gt`No model is available on ${{ label: envLabel }} yet. Configure a provider in Settings first.`}
          </Text>
        </View>
      </ThreadScreenFallback>
    );
  }

  const fallbackProject =
    members
      .map((member) =>
        projects.find((p) => p.environmentId === member.environmentId && p.id === member.projectId),
      )
      .find((p) => p !== undefined && !p.isScratch && operable.has(p.environmentId)) ??
    projects.find((p) => p.environmentId === targetEnvId) ??
    projects[0] ??
    null;

  const syntheticThread = draftThreadShell(
    {
      environmentId: targetEnvId,
      projectId: fallbackProject?.id ?? (projects[0]?.id as never),
      threadId: ThreadId.make(podOrchestratorThreadId(group.id, "draft")),
      modelSelection: fallbackModel,
      runtimeMode: targetSettings.defaultRuntimeMode,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      branch: null,
      worktreePath: null,
      createdAt: draftCreatedAt,
    },
    m,
  );

  const handleSend = async (): Promise<MessageId | null> => {
    const snapshot = getComposerDraftSnapshot(draftKey);
    const trimmed = snapshot.text.trim();
    if ((!trimmed && snapshot.attachments.length === 0) || submitting) return null;

    const currentPrediction = predictPodComposerRoute({
      text: trimmed,
      selectedThreadKey,
      members,
      digestsByKey: activeDigestsByKey,
    });

    setSubmitting(true);
    try {
      const now = new Date().toISOString();
      const messageId = MessageId.make(uuidv4());
      const commandId = CommandId.make(uuidv4());

      if (currentPrediction.kind === "thread") {
        const target = currentPrediction.thread;
        if (!operable.has(target.environmentId)) {
          Dialog.alert(gt`Cannot send`, gt`You do not have operate access on that machine.`);
          return null;
        }
        const queued = await settlePromise(() =>
          enqueueThreadOutboxMessage({
            environmentId: target.environmentId,
            threadId: target.id,
            messageId,
            commandId,
            text: trimmed,
            attachments: snapshot.attachments,
            modelSelection: target.modelSelection,
            runtimeMode: target.runtimeMode,
            interactionMode: target.interactionMode,
            createdAt: now,
          }),
        );
        if (AsyncResult.isFailure(queued)) {
          Dialog.alert(
            gt`Could not send message`,
            errorDisplayMessage(squashAtomCommandFailure(queued), m) ??
              gt`Check your connection and try again.`,
          );
          return null;
        }
        setSelectedThreadKey(null);
        setReceipt(gt`Sent to ${{ title: target.title }}`);
      } else if (currentPrediction.kind === "new") {
        let projectId = fallbackProject?.id ?? null;
        const envId = fallbackProject?.environmentId ?? targetEnvId;
        if (!projectId) {
          const scratch = await runAtomCommand(
            appAtomRegistry,
            projectEnvironment.openScratch,
            { environmentId: envId, input: {} },
            { reportFailure: false },
          );
          if (scratch._tag !== "Success") {
            Dialog.alert(gt`Could not start thread`, gt`Unable to open workspace.`);
            return null;
          }
          projectId = scratch.value.id;
        }
        const newThreadId = ThreadId.make(uuidv4());
        const envSettings =
          presentationById.get(envId)?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS;
        const envModel = resolveFallbackModel(envId, envSettings) ?? fallbackModel;
        const queued = await settlePromise(() =>
          enqueueThreadOutboxMessage({
            environmentId: envId,
            threadId: newThreadId,
            messageId,
            commandId,
            text: trimmed,
            attachments: snapshot.attachments,
            modelSelection: envModel,
            runtimeMode: envSettings.defaultRuntimeMode,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            creation: {
              projectId,
              workspaceMode: "local",
              branch: null,
              worktreePath: null,
              group,
            },
            createdAt: now,
          }),
        );
        if (AsyncResult.isFailure(queued)) {
          Dialog.alert(
            gt`Could not start thread`,
            errorDisplayMessage(squashAtomCommandFailure(queued), m) ??
              gt`Check your connection and try again.`,
          );
          return null;
        }
        setSelectedThreadKey(null);
        setReceipt(gt`Started new thread in ${{ pod: group.name }}`);
      } else {
        // Cross-Pod synthesis launches the Pod orchestrator thread
        const scratch = await runAtomCommand(
          appAtomRegistry,
          projectEnvironment.openScratch,
          { environmentId: targetEnvId, input: {} },
          { reportFailure: false },
        );
        if (scratch._tag !== "Success") {
          Dialog.alert(gt`Could not start Pod chat`, gt`Unable to open scratch workspace.`);
          return null;
        }
        const orchThreadId = ThreadId.make(podOrchestratorThreadId(group.id, uuidv4().slice(0, 8)));
        const queued = await settlePromise(() =>
          enqueueThreadOutboxMessage({
            environmentId: targetEnvId,
            threadId: orchThreadId,
            messageId,
            commandId,
            text: trimmed,
            attachments: snapshot.attachments,
            modelSelection: fallbackModel,
            runtimeMode: targetSettings.defaultRuntimeMode,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            creation: {
              projectId: scratch.value.id,
              workspaceMode: "local",
              branch: null,
              worktreePath: null,
              group,
            },
            createdAt: now,
          }),
        );
        if (AsyncResult.isFailure(queued)) {
          Dialog.alert(
            gt`Could not start Pod chat`,
            errorDisplayMessage(squashAtomCommandFailure(queued), m) ??
              gt`Check your connection and try again.`,
          );
          return null;
        }
        selectDetail({
          name: "Thread",
          params: { environmentId: String(targetEnvId), threadId: String(orchThreadId) },
        });
      }

      abortComposerDraftOperations(draftKey);
      clearComposerDraftContent(draftKey, { deferAttachmentCleanup: true });
      scheduleUnusedComposerAttachmentCleanup(snapshot.attachments);
      return messageId;
    } finally {
      setSubmitting(false);
    }
  };

  const nearNodes = layout.nodes.filter((n) => n.tier === "near");
  const midNodes = layout.nodes.filter((n) => n.tier === "mid");
  const farNodes = layout.nodes.filter((n) => n.tier === "far");

  const routeChipLabel =
    prediction.kind === "thread"
      ? `${prediction.pinned ? "↳" : "⇢"} ${podGravityShortTitle(prediction.thread.title, 22)}`
      : prediction.kind === "new"
        ? gt`⇢ + New thread in Pod`
        : prediction.kind === "pod"
          ? gt`⇢ Pod orchestrator`
          : gt`⇢ Auto-route`;

  const renderTierSection = (label: string, nodes: readonly PodGravityNode[]) =>
    nodes.length === 0 ? null : (
      <View className="gap-2">
        <Text className="text-[10px] font-t3-medium tracking-wider uppercase text-foreground-muted">
          {label}
        </Text>
        {nodes.map((node) => (
          <MobilePodThreadCard
            key={node.key}
            node={node}
            digest={activeDigestsByKey.get(node.key)}
            hostLabel={presentationById.get(node.thread.environmentId)?.entry.target.label ?? null}
            selected={selectedThreadKey === node.key}
            onSelect={() => setSelectedThreadKey(node.key)}
            onClear={() => setSelectedThreadKey(null)}
            onReplyHere={() => {
              setSelectedThreadKey(node.key);
              promptInputRef.current?.focus();
            }}
            onOpen={() =>
              selectDetail({
                name: "Thread",
                params: {
                  environmentId: String(node.thread.environmentId),
                  threadId: String(node.thread.id),
                },
              })
            }
          />
        ))}
      </View>
    );

  const podDraftContent = (headerInset: number, bottomInset: number) => (
    <ScrollView
      className="flex-1"
      contentContainerStyle={{
        paddingTop: headerInset + 10,
        paddingBottom: bottomInset + 16,
        paddingHorizontal: 14,
        gap: 12,
      }}
    >
      {/* Always-on Pod Brief */}
      <Pressable
        onPress={() => setSelectedThreadKey(null)}
        className="gap-2 rounded-2xl border border-border bg-surface p-3"
      >
        <View className="flex-row items-center justify-between gap-2">
          <Text className="text-[10px] font-t3-medium tracking-wider uppercase text-foreground-muted">
            {gt`Pod Brief`}
          </Text>
          {layout.counts.near > 0 ? <PodNotificationCountBadge count={layout.counts.near} /> : null}
        </View>
        <Text className="text-xs text-foreground">{brief.summary}</Text>
        {brief.nextItems.length > 0 ? (
          <View className="gap-1.5 pt-1">
            <Text className="text-[10px] font-t3-medium tracking-wider uppercase text-foreground-muted">
              {gt`What's Next`}
            </Text>
            {brief.nextItems.slice(0, 3).map((item) => (
              <Pressable
                key={item.key}
                onPress={(event) => {
                  event.stopPropagation();
                  setSelectedThreadKey(item.key);
                }}
                className={`flex-row items-center justify-between rounded-lg border px-2.5 py-1.5 ${
                  selectedThreadKey === item.key
                    ? "border-accent bg-accent/10"
                    : "border-border bg-screen"
                }`}
              >
                <Text className="min-w-0 flex-1 text-xs text-foreground" numberOfLines={1}>
                  {item.shortTitle} · {item.summary}
                </Text>
                {item.spokeNumber !== null ? (
                  <Text className="text-[10px] text-foreground-muted">#{item.spokeNumber} →</Text>
                ) : null}
              </Pressable>
            ))}
          </View>
        ) : null}
      </Pressable>

      {/* Gravity Well tiers: Near -> Mid -> Far */}
      <Pressable onPress={() => setSelectedThreadKey(null)} className="gap-3">
        {renderTierSection(gt`Near · Needs you`, nearNodes)}
        {renderTierSection(gt`Mid · Working`, midNodes)}
        {renderTierSection(gt`Far · Quiet`, farNodes)}
      </Pressable>
    </ScrollView>
  );

  const podDraftControls = () => (
    <View className="gap-1.5 px-2 pb-1">
      {receipt ? (
        <View className="flex-row items-center justify-between rounded-lg bg-surface-subtle px-2.5 py-1">
          <Text className="min-w-0 flex-1 text-xs text-foreground" numberOfLines={1}>
            ✓ {receipt}
          </Text>
          <Pressable onPress={() => setReceipt(null)}>
            <Text className="px-1 text-xs text-foreground-muted">×</Text>
          </Pressable>
        </View>
      ) : null}
      <View className="flex-row items-center gap-2">
        <Pressable
          onPress={() => {
            if (selectedThreadKey) setSelectedThreadKey(null);
          }}
          className="flex-row items-center gap-1 rounded-full border border-border bg-surface px-2.5 py-1"
        >
          <Text className="text-xs font-t3-medium text-foreground">{routeChipLabel}</Text>
          {selectedThreadKey ? <Text className="text-xs text-foreground-muted">×</Text> : null}
        </Pressable>
      </View>
    </View>
  );

  return (
    <ThreadScreenBinding
      environmentId={targetEnvId}
      header={<AppBar title={group.name} onBack={goBack} />}
      draftMode={{
        content: podDraftContent,
        controls: podDraftControls,
        editorRef: promptInputRef,
        sendBlockedReason: submitting ? gt`Sending…` : null,
        interactionLocked: submitting,
        autoStartVoiceToken: null,
      }}
      machineChip={{
        environmentId: targetEnvId,
        label: envLabel,
        machine: resolveEnvironmentMachineKind(serverConfig),
        picked: false,
        offline: connectionState !== "connected",
        accessibilityLabel: envLabel,
        onPress: null,
      }}
      canOperateThread={operable.has(targetEnvId)}
      selectedThread={syntheticThread}
      selectedThreadDetailRef={null}
      contentPresentation={{ kind: "ready" }}
      screenTone={connectionTone(
        connectionState,
        environmentRuntime?.connectionAwaitingApproval === true,
        m,
      )}
      connectionError={
        environmentRuntime ? runtimeConnectionErrorText(environmentRuntime, m) : null
      }
      environmentLabel={envLabel}
      feedbackSubmissions={[]}
      onDismissFeedback={() => {}}
      selectedThreadFeed={[]}
      activityRun={null}
      activeWorkStartedAt={null}
      isCompacting={false}
      creationState={null}
      activePendingApproval={null}
      activePendingApprovals={[]}
      respondingApprovalId={null}
      activePendingUserInput={null}
      activePendingUserInputDrafts={{}}
      activePendingUserInputAnswers={null}
      respondingUserInputId={null}
      connectionStateLabel={connectionState}
      activeThreadBusy={false}
      canStopThread={false}
      queuedRunEdit={null}
      composerDraftKey={draftKey}
      followUpBehavior="queue"
      canSteerActiveTurn={false}
      isSavingQueuedEdit={false}
      onCancelQueuedRunEdit={() => {}}
      onRemoveQueuedEditAttachment={() => {}}
      projectWorkspaceRoot={fallbackProject?.workspaceRoot ?? ""}
      threadCwd={fallbackProject?.workspaceRoot ?? ""}
      selectedThreadQueueCount={0}
      queuedMessages={[]}
      dispatchingMessageId={null}
      serverConfig={serverConfig}
      usesAutomaticContentInsets
      onOpenConnectionEditor={() => {}}
      onChangeDraftMessage={(value) => setComposerDraftText(draftKey, value)}
      onPickDraftMedia={onPickDraftMedia}
      onPickDraftFiles={onPickDraftFiles}
      onNativePasteImages={onNativePasteImages}
      onNativePasteText={onNativePasteText}
      onRemoveDraftImage={(attachmentId) => removeComposerDraftAttachment(draftKey, attachmentId)}
      onStopThread={() => {}}
      onResumeQueue={null}
      onSendMessage={handleSend}
      offersSideChat={false}
      onSendCommand={async () => null}
      onReconnectEnvironment={() => onReconnectEnvironment(targetEnvId)}
      canSwitchThreadProvider={false}
      onRespondToApproval={async () => {}}
      onSelectUserInputOption={() => {}}
      onChangeUserInputCustomAnswer={() => {}}
      onSubmitUserInput={async () => {}}
      onDismissUserInput={async () => {}}
    />
  );
}
