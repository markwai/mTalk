import type { ChatAttachment, VoiceClipTranscriptionErrorCode } from "@t3tools/contracts";
import { isVoiceClipAttachment, voiceMessageDuration } from "@t3tools/shared/speech";
import { msg } from "gt-i18n";

export type VoiceRecordingMode = "dictate" | "voice-clip" | "raw-audio";

export function resolveVoiceRecordingMode(
  mode: VoiceRecordingMode | null | undefined,
  legacyRawAudio: boolean | null | undefined,
): VoiceRecordingMode {
  if (mode === "dictate" || mode === "voice-clip" || mode === "raw-audio") {
    return mode;
  }
  return legacyRawAudio === true ? "raw-audio" : "dictate";
}

/** Stamps newly uploaded voice-clip WAVs as pending destination-machine transcription at send time. */
export function stampPendingVoiceClipAttachment<T extends ChatAttachment>(
  attachment: T,
  enabled: boolean,
): T {
  if (
    !enabled ||
    attachment.type !== "file" ||
    isVoiceClipAttachment(attachment) ||
    voiceMessageDuration(attachment) === null
  ) {
    return attachment;
  }
  return {
    ...attachment,
    transcription: { status: "pending" as const },
  };
}

export function voiceClipErrorMessage(errorCode: VoiceClipTranscriptionErrorCode | undefined) {
  switch (errorCode) {
    case "no_speech":
      return msg("No speech was detected in this recording.");
    case "invalid_audio":
      return msg("This recording couldn’t be read.");
    case "file_too_large":
      return msg("This recording is too large to transcribe.");
    case "model_not_installed":
      return msg("No voice model is installed on this machine.");
    case "download_failed":
      return msg("Couldn’t download the voice model on this machine.");
    case "download_cancelled":
      return msg("Voice model download was cancelled.");
    case "speech_unavailable":
      return msg("Voice transcription isn’t supported on this machine.");
    case "transcription_failed":
    case undefined:
      return msg("Voice transcription failed.");
  }
}
