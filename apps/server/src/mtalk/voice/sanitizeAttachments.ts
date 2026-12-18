import {
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type ChatAttachment,
  type VoiceClipTranscription,
} from "@t3tools/contracts";
import { isVoiceClipAttachment, voiceMessageDuration } from "@t3tools/shared/speech";

function stripTranscription(attachment: ChatAttachment): ChatAttachment {
  if (!isVoiceClipAttachment(attachment)) return attachment;
  const { transcription: _, ...rest } = attachment;
  return rest;
}

function isEligiblePendingVoiceClip(attachment: ChatAttachment): boolean {
  return (
    isVoiceClipAttachment(attachment) &&
    attachment.transcription.status === "pending" &&
    attachment.sizeBytes <= PROVIDER_SEND_TURN_MAX_FILE_BYTES &&
    voiceMessageDuration(attachment) !== null
  );
}

/**
 * Sanitizes client-submitted attachments at intake so callers can only request `{ status: "pending" }`
 * on newly uploaded voice-clip WAVs within the clip size cap, and can never forge transcripts or
 * overwrite server-owned transcription state on existing attachments during queued edits.
 */
export function sanitizeIncomingVoiceClipAttachments(input: {
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly allowPending: boolean;
  readonly newlyClaimedIds?: ReadonlySet<string>;
  readonly existingById?: ReadonlyMap<string, VoiceClipTranscription | undefined>;
}): Array<ChatAttachment> {
  return input.attachments.map((attachment) => {
    if (attachment.type !== "file") return attachment;
    if (input.existingById?.has(attachment.id)) {
      const existing = input.existingById.get(attachment.id);
      const stripped = stripTranscription(attachment);
      return existing === undefined || stripped.type !== "file"
        ? stripped
        : { ...stripped, transcription: existing };
    }
    const isNew = input.newlyClaimedIds === undefined || input.newlyClaimedIds.has(attachment.id);
    if (input.allowPending && isNew && isEligiblePendingVoiceClip(attachment)) {
      const stripped = stripTranscription(attachment);
      return stripped.type === "file"
        ? { ...stripped, transcription: { status: "pending" } }
        : stripped;
    }
    return stripTranscription(attachment);
  });
}
