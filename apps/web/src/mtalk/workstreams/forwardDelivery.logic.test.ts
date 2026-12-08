import { it, expect, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId, MessageId } from "@t3tools/contracts";
import { deliverForward } from "./forwardDelivery.logic";
const forward = {
  id: "forward",
  environmentId: EnvironmentId.make("machine"),
  threadId: ThreadId.make("member"),
  leadThreadId: ThreadId.make("lead"),
  sourceMessageId: MessageId.make("original"),
  text: "exact",
  attachments: [],
};
it("acknowledges a committed message even when the target became blocked after a lost acknowledgement", async () => {
  const send = vi.fn(async () => true),
    acknowledge = vi.fn(async () => {});
  await deliverForward(forward, {
    blocked: true,
    alreadyDelivered: async () => true,
    send,
    acknowledge,
  });
  expect(send).not.toHaveBeenCalled();
  expect(acknowledge).toHaveBeenCalledOnce();
});
it("neither sends nor acknowledges a fresh forward into an approval or settled target", async () => {
  const send = vi.fn(async () => true),
    acknowledge = vi.fn(async () => {});
  await deliverForward(forward, {
    blocked: true,
    alreadyDelivered: async () => false,
    send,
    acknowledge,
  });
  expect(send).not.toHaveBeenCalled();
  expect(acknowledge).not.toHaveBeenCalled();
});
it("keeps failed delivery pending for a replay-safe retry", async () => {
  const acknowledge = vi.fn(async () => {});
  await deliverForward(forward, {
    blocked: false,
    alreadyDelivered: async () => false,
    send: async () => false,
    acknowledge,
  });
  expect(acknowledge).not.toHaveBeenCalled();
});
