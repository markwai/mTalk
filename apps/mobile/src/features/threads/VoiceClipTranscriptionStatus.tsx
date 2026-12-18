import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { voiceClipErrorMessage } from "@t3tools/client-runtime/voice-input";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type MessageId,
  type ThreadId,
  type VoiceClipTranscription,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { threadEnvironment } from "../../state/threads";
import { voiceSpeechModelsAtom } from "../voice-input/voiceDestination";

export function VoiceClipTranscriptionStatus(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly messageId: MessageId;
  readonly transcription: VoiceClipTranscription;
  readonly canOperateThread?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const canOperateEnvironment = useEnvironmentScope(
    props.environmentId,
    AuthOrchestrationOperateScope,
  );
  const canOperateThread = props.canOperateThread ?? canOperateEnvironment;
  const environment = useAtomValue(environmentPresentations.presentationAtom(props.environmentId));
  const modelsResult = useAtomValue(voiceSpeechModelsAtom(props.environmentId));
  const refreshModels = useAtomRefresh(voiceSpeechModelsAtom(props.environmentId));
  const retryVoiceClip = useAtomCommand(
    threadEnvironment.retryVoiceClipTranscription,
    "retry voice clip transcription",
  );
  const [retrying, setRetrying] = useState(false);
  const isPending = props.transcription.status === "pending";

  const isDownloadingModel =
    isPending &&
    modelsResult._tag === "Success" &&
    (modelsResult.value?.models ?? []).some(
      (model) => model.state === "downloading" || model.state === "verifying",
    );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- checks model download status once on pending start and polls only while a download is active
  useEffect(() => {
    if (!isPending) return;
    refreshModels();
  }, [isPending, refreshModels]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes download percentage while a model download is actively running
  useEffect(() => {
    if (!isDownloadingModel) return;
    const timer = setInterval(() => {
      refreshModels();
    }, 1500);
    return () => {
      clearInterval(timer);
    };
  }, [isDownloadingModel, refreshModels]);

  if (props.transcription.status === "completed") {
    return null;
  }

  const machineLabel =
    environment?.serverConfig?.environment.label ?? environment?.entry.target.label ?? null;

  if (props.transcription.status === "pending") {
    const models = AsyncResult.isSuccess(modelsResult) ? (modelsResult.value?.models ?? []) : [];
    const active = models.find(
      (model) => model.state === "downloading" || model.state === "verifying",
    );
    const percent =
      active && active.size > 0 && active.downloaded !== undefined
        ? Math.min(100, Math.max(0, Math.round((active.downloaded / active.size) * 100)))
        : null;
    const label = active
      ? active.state === "verifying"
        ? gt`Verifying ${{ model: active.name }}…`
        : percent !== null
          ? gt`Downloading ${{ model: active.name }} (${{ percent }}%)…`
          : gt`Downloading ${{ model: active.name }}…`
      : machineLabel
        ? gt`Transcribing on ${{ machine: machineLabel }}…`
        : gt`Transcribing…`;
    return (
      <Text className="pt-0.5 text-xs text-foreground-muted" numberOfLines={2}>
        {label}
      </Text>
    );
  }

  const errorText = m(voiceClipErrorMessage(props.transcription.errorCode));
  const canRetry = canOperateThread && props.threadId !== null;
  const handleRetry = () => {
    if (!props.threadId || retrying) return;
    setRetrying(true);
    void retryVoiceClip({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        messageId: props.messageId,
      },
    }).finally(() => setRetrying(false));
  };

  return (
    <View className="flex-row flex-wrap items-center gap-2 pt-0.5">
      <Text accessibilityRole="alert" className="shrink text-xs text-danger-foreground">
        {errorText}
      </Text>
      {canRetry ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Retry`}
          disabled={retrying}
          onPress={handleRetry}
          className="flex-row items-center gap-1 rounded-full border border-border bg-card px-2.5 py-1 active:opacity-70 disabled:opacity-50"
        >
          <SymbolView
            name="arrow.clockwise"
            size={11}
            tintColorClassName="accent-foreground"
            type="monochrome"
          />
          <Text className="font-t3-medium text-xs text-foreground">{gt`Retry`}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
