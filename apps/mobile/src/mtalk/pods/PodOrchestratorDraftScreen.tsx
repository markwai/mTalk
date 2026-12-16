import { useAtomValue } from "@effect/atom-react";
import { pickPodOrchestratorEnvironment } from "@t3tools/client-runtime/mtalk/pods";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  ThreadId,
  type ModelSelection,
  type ThreadGroup,
} from "@t3tools/contracts";
import {
  findPodOrchestrator,
  isPodOrchestratorThread,
  podOrchestratorCommandId,
  podOrchestratorThreadId,
} from "@t3tools/shared/mtalk/pods";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironments } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { readConnectedPodEnvironmentIds, readOperablePodEnvironmentIds } from "./state";

export type PodOrchestratorDraftScreenProps = StaticScreenProps<{
  readonly groupId: string;
}>;

export function PodOrchestratorDraftScreen(props: PodOrchestratorDraftScreenProps) {
  const { groupId } = props.route.params;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const threads = useAtomValue(environmentThreadShells.threadShellsAtom);
  const { environments, presentationById } = useEnvironments();

  const existing = findPodOrchestrator(threads, groupId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the live orchestrator thread immediately once created
  useEffect(() => {
    if (!existing) return;
    navigation.navigate("Thread", {
      environmentId: String(existing.environmentId),
      threadId: String(existing.id),
    });
  }, [existing, navigation]);

  const members = threads.filter(
    (t) => t.archivedAt === null && t.group?.id === groupId && !isPodOrchestratorThread(t),
  );
  const group: ThreadGroup | null = members[0]?.group ?? null;

  const [prompt, setPrompt] = useState("");
  const [sending, setSending] = useState(false);

  const connected = readConnectedPodEnvironmentIds();
  const operable = readOperablePodEnvironmentIds(connected);
  const primaryId = environments[0]?.environmentId ?? null;
  const targetEnvId = pickPodOrchestratorEnvironment({
    memberEnvironmentIds: members.map((m) => m.environmentId),
    operableEnvironmentIds: operable,
    primaryEnvironmentId: primaryId,
  });

  const handleSend = async () => {
    const text = prompt.trim();
    if (!text || sending || !group || !targetEnvId) return;
    setSending(true);
    try {
      const scratchResult = await runAtomCommand(
        appAtomRegistry,
        projectEnvironment.openScratch,
        { environmentId: targetEnvId, input: {} },
        { reportFailure: false },
      );
      if (scratchResult._tag !== "Success") {
        Dialog.alert(gt`Could not start Pod chat`, gt`Unable to open scratch workspace.`);
        setSending(false);
        return;
      }

      const env = presentationById.get(targetEnvId);
      const settings = env?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS;
      const providers =
        appAtomRegistry.get(serverEnvironment.providersValueAtom(targetEnvId)) ?? [];
      const fallbackModel: ModelSelection | null = (() => {
        if (settings.defaultModelSelection) return settings.defaultModelSelection;
        for (const p of providers) {
          const first = p.models.find((m) => !m.isLegacy);
          if (p.enabled && p.installed && first) {
            return { instanceId: p.instanceId, model: first.slug };
          }
        }
        return null;
      })();

      if (!fallbackModel) {
        Dialog.alert(gt`No model available`, gt`Configure a provider in Settings first.`);
        setSending(false);
        return;
      }

      const baseId = podOrchestratorThreadId(group.id);
      const hasArchivedBase = threads.some(
        (t) => t.environmentId === targetEnvId && t.id === baseId && t.archivedAt !== null,
      );
      const threadId = ThreadId.make(
        hasArchivedBase ? `${baseId}:${uuidv4().slice(0, 8)}` : baseId,
      );
      const commandId = CommandId.make(
        hasArchivedBase
          ? `pod-orch:create:${group.id}:${uuidv4().slice(0, 8)}`
          : podOrchestratorCommandId(group.id),
      );

      const started = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.startTurn,
        {
          environmentId: targetEnvId,
          input: {
            commandId,
            threadId,
            creationSource: "mobile",
            runtimeMode: settings.defaultRuntimeMode,
            interactionMode: "default",
            modelSelection: fallbackModel,
            bootstrap: {
              createThread: {
                projectId: scratchResult.value.id,
                title: group.name,
                modelSelection: fallbackModel,
                runtimeMode: settings.defaultRuntimeMode,
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                createdAt: new Date().toISOString(),
                group,
              },
            },
            message: {
              messageId: MessageId.make(uuidv4()),
              role: "user",
              text,
              attachments: [],
            },
          },
        },
        { reportFailure: false },
      );

      if (started._tag !== "Success") {
        Dialog.alert(gt`Could not start Pod chat`, gt`Check your connection and try again.`);
        setSending(false);
        return;
      }

      navigation.navigate("Thread", {
        environmentId: String(targetEnvId),
        threadId: String(threadId),
      });
    } catch {
      Dialog.alert(gt`Could not start Pod chat`, gt`Check your connection and try again.`);
      setSending(false);
    }
  };

  if (existing) return null;

  return (
    <View
      className="flex-1 bg-screen px-5 pt-4"
      style={{ paddingBottom: Math.max(insets.bottom, 16) }}
    >
      <ScrollView className="flex-1" contentContainerClassName="gap-4 pb-6">
        <View className="gap-1">
          <Text className="text-xl font-t3-bold text-foreground">{group?.name ?? gt`Pod`}</Text>
          <Text className="text-sm text-foreground-muted">
            {gt`Top-level orchestrator for this Pod. Ask for status, steer member threads, or launch new threads in this Pod.`}
          </Text>
        </View>

        {members.length > 0 ? (
          <View className="gap-2">
            <Text className="text-xs font-t3-medium text-foreground-muted">
              {gt`Member threads`}
            </Text>
            {members.map((member) => (
              <Pressable
                key={`${member.environmentId}:${member.id}`}
                onPress={() =>
                  navigation.navigate("Thread", {
                    environmentId: String(member.environmentId),
                    threadId: String(member.id),
                  })
                }
                className="rounded-xl bg-surface-subtle px-3 py-2.5"
              >
                <Text className="text-sm font-t3-medium text-foreground" numberOfLines={1}>
                  {member.title}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}
      </ScrollView>

      <View className="gap-2 rounded-2xl border border-border bg-surface p-3">
        <TextInput
          value={prompt}
          onChangeText={setPrompt}
          placeholder={gt`Coordinate this Pod…`}
          multiline
          className="min-h-16 text-sm text-foreground"
        />
        <Pressable
          accessibilityRole="button"
          disabled={sending || !prompt.trim() || !group || !targetEnvId}
          onPress={() => void handleSend()}
          className="items-center justify-center rounded-xl bg-accent py-2.5"
        >
          {sending ? (
            <ActivityIndicator size="small" />
          ) : (
            <Text className="text-sm font-t3-medium text-foreground">{gt`Start Pod chat`}</Text>
          )}
        </Pressable>
      </View>
    </View>
  );
}
