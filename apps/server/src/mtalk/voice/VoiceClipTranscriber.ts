import {
  CommandId,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type ChatAttachmentId,
  type MessageId,
  type SpeechTranscriptionOptions,
  type ThreadId,
  type VoiceClipTranscription,
  type VoiceClipTranscriptionErrorCode,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  decodeVoiceClipWavPcm16,
  isVoiceClipAttachment,
  resolveSpeechVocabulary,
} from "@t3tools/shared/speech";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SpeechService from "../../speech/SpeechService.ts";

export class VoiceClipTranscriberError extends Schema.TaggedError<VoiceClipTranscriberError>()(
  "VoiceClipTranscriberError",
  {
    threadId: Schema.String,
    messageId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to transcribe voice clip attachment.";
  }
}

export class VoiceClipTranscriber extends Context.Service<
  VoiceClipTranscriber,
  {
    readonly transcribeMessage: (input: {
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly effectId: string;
      readonly allowAutoDownload: boolean;
    }) => Effect.Effect<void, VoiceClipTranscriberError>;
    readonly failPendingMessage: (input: {
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly effectId: string;
    }) => Effect.Effect<void>;
  }
>()("t3/mtalk/voice/VoiceClipTranscriber") {}

function mapSpeechErrorToCode(error: SpeechService.SpeechError): VoiceClipTranscriptionErrorCode {
  switch (error._tag) {
    case "SpeechUnsupportedPlatformError":
      return "speech_unavailable";
    case "SpeechModelNotFoundError":
      return "model_not_installed";
    case "SpeechDownloadCancelledError":
      return "download_cancelled";
    case "SpeechInvalidAudioError":
      return "invalid_audio";
    case "SpeechOperationError":
      return error.operation === "model download" ? "download_failed" : "transcription_failed";
    case "SpeechBusyError":
      return "transcription_failed";
  }
}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const speechOption = yield* Effect.serviceOption(SpeechService.SpeechService);
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;

  const transcribeMessage: VoiceClipTranscriber["Service"]["transcribeMessage"] = Effect.fn(
    "VoiceClipTranscriber.transcribeMessage",
  )(function* (input) {
    yield* Effect.annotateCurrentSpan({
      threadId: input.threadId,
      messageId: input.messageId,
      effectId: input.effectId,
    });
    const projection = yield* projectionStore
      .getThreadRecords(input.threadId, ["messages", "runs"], {
        messageIds: [input.messageId],
      })
      .pipe(
        Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
        Effect.mapError(
          (cause) =>
            new VoiceClipTranscriberError({
              threadId: input.threadId,
              messageId: input.messageId,
              cause,
            }),
        ),
      );
    if (projection === null || projection.thread.deletedAt !== null) return;
    const message = projection.messages.find((candidate) => candidate.id === input.messageId);
    if (message === undefined) return;
    const run =
      message.runId === null
        ? undefined
        : projection.runs.find((candidate) => candidate.id === message.runId);
    if (
      run !== undefined &&
      run.status !== "preparing" &&
      run.status !== "queued" &&
      run.status !== "starting"
    ) {
      return;
    }

    const pendingClips = message.attachments.filter(
      (attachment) =>
        isVoiceClipAttachment(attachment) && attachment.transcription.status === "pending",
    );
    if (pendingClips.length === 0) return;

    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new VoiceClipTranscriberError({
            threadId: input.threadId,
            messageId: input.messageId,
            cause,
          }),
      ),
    );
    const projectWords = resolveProjectSettings(settings, projection.thread.projectId).settings
      .speechProjectCustomWords;
    const vocabulary = resolveSpeechVocabulary({
      personal: [],
      project: projectWords,
    });
    const speechOptions: SpeechTranscriptionOptions = {
      speechLanguage: "auto",
      speechTranslateToEnglish: false,
      speechCustomWords: vocabulary.speechCustomWords,
      speechHints: vocabulary.speechHints,
      speechRemoveFillerWords: false,
      speechSilenceFiltering: true,
      speechCorrectionWord: "",
    };

    const results: Array<{
      readonly attachmentId: ChatAttachmentId;
      readonly transcription: VoiceClipTranscription;
    }> = [];

    for (const clip of pendingClips) {
      if (clip.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
        results.push({
          attachmentId: clip.id,
          transcription: { status: "failed", errorCode: "file_too_large" },
        });
        continue;
      }
      const filePath = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment: clip,
      });
      if (filePath === null) {
        results.push({
          attachmentId: clip.id,
          transcription: { status: "failed", errorCode: "invalid_audio" },
        });
        continue;
      }
      const stat = yield* fileSystem.stat(filePath).pipe(Effect.orElseSucceed(() => null));
      if (stat === null) {
        results.push({
          attachmentId: clip.id,
          transcription: { status: "failed", errorCode: "invalid_audio" },
        });
        continue;
      }
      if (Number(stat.size) > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
        results.push({
          attachmentId: clip.id,
          transcription: { status: "failed", errorCode: "file_too_large" },
        });
        continue;
      }
      const bytes = yield* fileSystem
        .readFile(filePath)
        .pipe(Effect.orElseSucceed(() => null as Uint8Array | null));
      if (bytes === null) {
        results.push({
          attachmentId: clip.id,
          transcription: { status: "failed", errorCode: "invalid_audio" },
        });
        continue;
      }
      if (bytes.byteLength > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
        results.push({
          attachmentId: clip.id,
          transcription: { status: "failed", errorCode: "file_too_large" },
        });
        continue;
      }
      const pcm16 = decodeVoiceClipWavPcm16(bytes);
      if (pcm16 === null) {
        results.push({
          attachmentId: clip.id,
          transcription: { status: "failed", errorCode: "invalid_audio" },
        });
        continue;
      }

      if (Option.isNone(speechOption)) {
        results.push({
          attachmentId: clip.id,
          transcription: { status: "failed", errorCode: "speech_unavailable" },
        });
        continue;
      }

      const outcome = yield* speechOption.value
        .transcribeVoiceClip({
          pcmBytes: pcm16,
          options: speechOptions,
          encoding: "pcm16",
          allowAutoDownload: input.allowAutoDownload,
        })
        .pipe(
          Effect.map((result) => ({ ok: true as const, ...result })),
          Effect.catch((error) =>
            error._tag === "SpeechBusyError"
              ? Effect.fail(
                  new VoiceClipTranscriberError({
                    threadId: input.threadId,
                    messageId: input.messageId,
                    cause: error,
                  }),
                )
              : Effect.succeed({ ok: false as const, errorCode: mapSpeechErrorToCode(error) }),
          ),
        );

      if (!outcome.ok) {
        results.push({
          attachmentId: clip.id,
          transcription: { status: "failed", errorCode: outcome.errorCode },
        });
        continue;
      }
      const transcript = outcome.text.trim();
      if (transcript.length === 0) {
        results.push({
          attachmentId: clip.id,
          transcription: {
            status: "failed",
            errorCode: "no_speech",
            modelId: outcome.modelId,
          },
        });
        continue;
      }
      results.push({
        attachmentId: clip.id,
        transcription: {
          status: "completed",
          transcript,
          modelId: outcome.modelId,
        },
      });
    }

    yield* threads
      .dispatch({
        type: "voice-clip.transcription.settle",
        commandId: CommandId.make(`command:voice-clip-settle:${input.effectId}`),
        threadId: input.threadId,
        messageId: input.messageId,
        results,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new VoiceClipTranscriberError({
              threadId: input.threadId,
              messageId: input.messageId,
              cause,
            }),
        ),
      );
  });

  const failPendingMessage: VoiceClipTranscriber["Service"]["failPendingMessage"] = Effect.fn(
    "VoiceClipTranscriber.failPendingMessage",
  )(function* (input) {
    const projection = yield* projectionStore
      .getThreadRecords(input.threadId, ["messages"], { messageIds: [input.messageId] })
      .pipe(Effect.orElseSucceed(() => null));
    if (projection === null || projection.thread.deletedAt !== null) return;
    const message = projection.messages.find((candidate) => candidate.id === input.messageId);
    if (message === undefined) return;
    const pendingClips = message.attachments.filter(
      (attachment) =>
        isVoiceClipAttachment(attachment) && attachment.transcription.status === "pending",
    );
    if (pendingClips.length === 0) return;
    yield* threads
      .dispatch({
        type: "voice-clip.transcription.settle",
        commandId: CommandId.make(`command:voice-clip-terminal-fail:${input.effectId}`),
        threadId: input.threadId,
        messageId: input.messageId,
        results: pendingClips.map((clip) => ({
          attachmentId: clip.id,
          transcription: { status: "failed" as const, errorCode: "transcription_failed" as const },
        })),
      })
      .pipe(Effect.ignore);
  });

  return VoiceClipTranscriber.of({ transcribeMessage, failPendingMessage });
});

export const layer = Layer.effect(VoiceClipTranscriber, make);
