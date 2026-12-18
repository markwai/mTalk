import type {
  EnvironmentId,
  MessageId,
  ThreadId,
  VoiceClipTranscription,
} from "@t3tools/contracts";
import {
  getEnvironmentSpeechModels,
  voiceClipErrorMessage,
} from "@t3tools/client-runtime/voice-input";
import * as Option from "effect/Option";
import { useGT, useMessages } from "gt-react";
import { RotateCwIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import { useEnvironment } from "../../state/environments";
import { usePreparedConnection } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

interface DownloadProgress {
  readonly modelName: string;
  readonly percent: number | null;
  readonly verifying: boolean;
}

export function VoiceClipTranscriptionStatus(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly messageId: MessageId;
  readonly transcription: VoiceClipTranscription;
  readonly canOperateThread: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const environment = useEnvironment(props.environmentId);
  const prepared = Option.getOrNull(usePreparedConnection(props.environmentId));
  const retryVoiceClip = useAtomCommand(threadEnvironment.retryVoiceClipTranscription);
  const [retrying, setRetrying] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState<DownloadProgress | null>(null);
  const isPending = props.transcription.status === "pending";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls environment model download status while a download is active for a pending voice clip
  useEffect(() => {
    if (!isPending || !prepared) {
      return;
    }
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const result = await runEnvironmentSpeech(getEnvironmentSpeechModels(prepared, false));
        if (cancelled) return;
        const active = result.models.find(
          (model) => model.state === "downloading" || model.state === "verifying",
        );
        if (!active) {
          setDownloadProgress(null);
          return;
        }
        const percent =
          active.size > 0 && active.downloaded !== undefined
            ? Math.min(100, Math.max(0, Math.round((active.downloaded / active.size) * 100)))
            : null;
        setDownloadProgress({
          modelName: active.name,
          percent,
          verifying: active.state === "verifying",
        });
        timer = window.setTimeout(() => {
          void poll();
        }, 1500);
      } catch {
        // Ignore transient poll errors; the server event still delivers transcription completion.
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [isPending, prepared]);

  if (props.transcription.status === "completed") {
    return null;
  }

  const machineLabel =
    environment?.serverConfig?.environment.label ?? environment?.entry.target.label ?? null;

  const activeDownloadProgress = isPending && prepared ? downloadProgress : null;
  if (props.transcription.status === "pending") {
    const label = activeDownloadProgress
      ? activeDownloadProgress.verifying
        ? gt`Verifying ${{ model: activeDownloadProgress.modelName }}…`
        : activeDownloadProgress.percent !== null
          ? gt`Downloading ${{ model: activeDownloadProgress.modelName }} (${{ percent: activeDownloadProgress.percent }}%)…`
          : gt`Downloading ${{ model: activeDownloadProgress.modelName }}…`
      : machineLabel
        ? gt`Transcribing on ${{ machine: machineLabel }}…`
        : gt`Transcribing…`;
    return <p className="text-xs text-muted-foreground">{label}</p>;
  }

  const errorText = m(voiceClipErrorMessage(props.transcription.errorCode));
  const canRetry = props.canOperateThread && props.threadId !== null;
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
    <div className="flex flex-wrap items-center gap-2 text-xs text-destructive">
      <span>{errorText}</span>
      {canRetry ? (
        <Button type="button" variant="outline" size="xs" disabled={retrying} onClick={handleRetry}>
          <RotateCwIcon className="size-3" />
          {gt`Retry`}
        </Button>
      ) : null}
    </div>
  );
}
