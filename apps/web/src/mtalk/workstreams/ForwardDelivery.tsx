import { deliverForward, forwardedMessageId } from "./forwardDelivery.logic";
import { pendingProjectionRead } from "./state";
import { useEffect, useRef } from "react";
import { CommandId, MessageId, AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { orchestrationEnvironment } from "../../state/orchestration";
import { readThreadShell } from "../../state/entities";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { readEnvironmentScope } from "../../state/session";
import { commands } from "./state";
import { useStableCallback } from "../../hooks/useStableCallback";

export function WorkstreamForwardDelivery() {
  const ids = useConnectedEnvironmentIds();
  const pending = useStableCallback(useAtomCommand(commands.forwards, { reportFailure: false }));
  const acknowledge = useStableCallback(
    useAtomCommand(commands.forwardAck, { reportFailure: false }),
  );
  const readProjection = useStableCallback(
    useAtomCommand(pendingProjectionRead, { reportFailure: false }),
  );
  const dispatch = useStableCallback(
    useOrchestrationCommand(orchestrationEnvironment.v2.dispatchCommand, { reportFailure: false }),
  );
  const running = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drain the server's durable outbox using this user's independently authorized connections, with replay-safe command ids
  useEffect(() => {
    const drain = async () => {
      if (running.current) return;
      running.current = true;
      try {
        for (const id of ids) {
          if (!readEnvironmentScope(id, AuthOrchestrationOperateScope)) continue;
          let after: string | undefined;
          while (true) {
            const result = await pending({ environmentId: id, input: after ? { after } : {} });
            if (result._tag !== "Success" || !result.value.length) break;
            for (const forward of result.value) {
              if (
                !ids.includes(forward.environmentId) ||
                !readEnvironmentScope(forward.environmentId, AuthOrchestrationOperateScope)
              )
                continue;
              const shell = readThreadShell(
                scopeThreadRef(forward.environmentId, forward.threadId),
              );
              await deliverForward(forward, {
                blocked:
                  !shell ||
                  !!shell.archivedAt ||
                  !!shell.deletedAt ||
                  shell.hasPendingApprovals ||
                  shell.hasPendingUserInput ||
                  !!shell.settledAt,
                alreadyDelivered: async () => {
                  const projection = await readProjection({
                    environmentId: forward.environmentId,
                    input: { threadId: forward.threadId },
                  });
                  return (
                    projection._tag === "Success" &&
                    projection.value.messages.some((m) => m.id === forwardedMessageId(forward))
                  );
                },
                send: async () =>
                  (
                    await dispatch({
                      environmentId: forward.environmentId,
                      input: {
                        type: "message.dispatch",
                        commandId: CommandId.make(forwardedMessageId(forward)),
                        threadId: forward.threadId,
                        messageId: MessageId.make(forwardedMessageId(forward)),
                        text: forward.text,
                        attachments: forward.attachments,
                        dispatchMode: { type: "queue_after_active" },
                        explicitQueue: true,
                        createdBy: "user",
                        creationSource: "web",
                      },
                    })
                  )._tag === "Success",
                acknowledge: () => acknowledge({ environmentId: id, input: { id: forward.id } }),
              });
            }
            if (result.value.length < 100) break;
            after = result.value.at(-1)?.id;
          }
        }
      } finally {
        running.current = false;
      }
    };
    void drain();
    const timer = setInterval(() => {
      void drain();
    }, 2000);
    return () => clearInterval(timer);
  }, [ids, pending, acknowledge, dispatch, readProjection]);
  return null;
}
