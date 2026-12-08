import type { WorkstreamForward } from "@t3tools/contracts";
export const forwardedMessageId = (forward: WorkstreamForward) => `ws:forward:${forward.id}`;
export async function deliverForward(
  forward: WorkstreamForward,
  options: {
    blocked: boolean;
    alreadyDelivered: () => Promise<boolean>;
    send: () => Promise<boolean>;
    acknowledge: () => Promise<unknown>;
  },
) {
  if (options.blocked) {
    if (await options.alreadyDelivered()) await options.acknowledge();
    return;
  }
  if (await options.send()) await options.acknowledge();
}
