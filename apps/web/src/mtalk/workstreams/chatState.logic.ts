import type { EnvironmentId } from "@t3tools/contracts";
import type { PendingWorkstreamSend } from "@t3tools/client-runtime/mtalk/workstreamChatState";
export {
  pruneWorkstreamTabs,
  workstreamSendIdentity,
  workstreamSendPayload,
  recoveredWorkstreamSend,
  workstreamMessageRun,
  workstreamReceiptAnswer,
  recoverPendingSend,
  type PendingWorkstreamSend,
  type SendAttachmentMeta,
} from "@t3tools/client-runtime/mtalk/workstreamChatState";

/** Only an explicit move can turn an unverified send into an ordinary draft. */
export function movePendingSend(
  pending: PendingWorkstreamSend,
  destination: EnvironmentId,
  text: string,
) {
  if (pending.environmentId === destination) return { pending, text };
  return {
    pending: null,
    text: !text
      ? pending.text
      : !pending.text || text.includes(pending.text)
        ? text
        : `${text}\n\n${pending.text}`,
  };
}
