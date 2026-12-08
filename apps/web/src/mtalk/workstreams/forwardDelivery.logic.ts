import { CommandId, MessageId, type WorkstreamForward } from "@t3tools/contracts";
export const forwardedMessageId = (forward: WorkstreamForward) => `ws:forward:${forward.id}`;
export const forwardPayload = (forward: WorkstreamForward) => ({
  type: "message.dispatch" as const,
  commandId: CommandId.make(forwardedMessageId(forward)),
  threadId: forward.threadId,
  messageId: MessageId.make(forwardedMessageId(forward)),
  text: forward.text,
  attachments: forward.attachments,
  dispatchMode: { type: "queue_after_active" as const },
  explicitQueue: true as const,
  createdBy: "user" as const,
  creationSource: "web" as const,
});
export async function deliverForward<A>(
  forward: WorkstreamForward,
  options: {
    blocked: string | null;
    alreadyDelivered: () => Promise<boolean>;
    send: () => Promise<boolean>;
    acknowledge: (reason?: string) => Promise<A>;
    now?: number;
  },
) {
  if (forward.status && forward.status !== "pending") return;
  if (options.blocked) {
    if (await options.alreadyDelivered()) return options.acknowledge();
    return options.acknowledge(options.blocked);
  }
  if (await options.send()) return options.acknowledge();
  if (await options.alreadyDelivered()) return options.acknowledge();
  if ((options.now ?? Date.now()) - (forward.createdAt ?? Date.now()) >= 600_000)
    return options.acknowledge("Connection unavailable for 10 minutes");
}
