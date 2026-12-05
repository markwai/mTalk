import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { threadMoveUserMessageId, type ThreadId, type EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { RotateCcwIcon } from "lucide-react";
import { useState } from "react";

import { newMessageId } from "~/lib/utils";
import { useQuietThreadProjection } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";

/**
 * Sends again the message a move carried, when it landed here but could not start: once the
 * thread's model or provider is fixed, the same message, attachments and context go as a new turn.
 */
export function ResendMovedMessage(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const projection = useQuietThreadProjection({
    environmentId: props.environmentId,
    threadId: props.threadId,
  })?.projection;
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const [sending, setSending] = useState(false);
  const messageId = threadMoveUserMessageId(props.threadId);
  const message = projection?.messages.find((candidate) => candidate.id === messageId);
  const thread = projection?.thread;
  // Sent once already: a later turn ran, so there is nothing left to send.
  const sent = projection?.runs.some((run) => run.status !== "queued") ?? false;
  if (message === undefined || thread === undefined || sent) return null;
  return (
    <div className="ms-7 pb-1">
      <Button
        type="button"
        size="xs"
        variant="outline"
        disabled={sending}
        onClick={() => {
          setSending(true);
          void startTurn({
            environmentId: props.environmentId,
            input: {
              threadId: props.threadId,
              message: {
                messageId: newMessageId(),
                role: "user",
                text: message.text,
                attachments: message.attachments,
                ...(message.context === undefined ? {} : { context: message.context }),
              },
              modelSelection: thread.modelSelection,
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
            },
          }).then((result) => {
            setSending(false);
            if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: gt`Message not sent`,
                ...(error instanceof Error ? { description: error.message } : {}),
              }),
            );
          });
        }}
      >
        <RotateCcwIcon aria-hidden />
        <T>Send again</T>
      </Button>
    </div>
  );
}
