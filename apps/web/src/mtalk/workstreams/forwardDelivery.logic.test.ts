import { it, expect, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId, MessageId } from "@t3tools/contracts";
import { deliverForward, forwardPayload } from "./forwardDelivery.logic";
const forward = {
  id: "forward",
  environmentId: EnvironmentId.make("machine"),
  threadId: ThreadId.make("member"),
  leadThreadId: ThreadId.make("lead"),
  sourceMessageId: MessageId.make("original"),
  text: "  exact\n",
  attachments: [],
  createdAt: 1,
};
it("sends as the user with stable identity and queue-after-active, without reading the projection on success", async () => {
  const send = vi.fn(async () => true),
    acknowledge = vi.fn(async () => {}),
    alreadyDelivered = vi.fn(async () => false);
  expect(forwardPayload(forward)).toMatchObject({
    createdBy: "user",
    text: forward.text,
    dispatchMode: { type: "queue_after_active" },
    commandId: "ws:forward:forward",
    messageId: "ws:forward:forward",
  });
  expect(forwardPayload(forward)).toEqual(forwardPayload({ ...forward }));
  await deliverForward(forward, { blocked: null, alreadyDelivered, send, acknowledge });
  expect(alreadyDelivered).not.toHaveBeenCalled();
  expect(acknowledge).toHaveBeenCalledExactlyOnceWith();
});
it("fails fresh blocked targets after checking the stable message receipt, without sending", async () => {
  for (const reason of [
    "Thread was archived",
    "Thread was deleted",
    "Thread is settled",
    "Thread has an approval pending",
    "Thread has a question pending",
  ]) {
    const send = vi.fn(async () => true),
      acknowledge = vi.fn(async () => {}),
      alreadyDelivered = vi.fn(async () => false);
    await deliverForward(forward, { blocked: reason, alreadyDelivered, send, acknowledge });
    expect(send).not.toHaveBeenCalled();
    expect(alreadyDelivered).toHaveBeenCalledOnce();
    expect(acknowledge).toHaveBeenCalledWith(reason);
  }
});
it("recovers a lost send acknowledgement after a failed retry, and expires transient failures after ten minutes", async () => {
  for (const [now, committed, reason] of [
    [600000, false, null],
    [600001, false, "Connection unavailable for 10 minutes"],
    [600001, true, undefined],
  ] as const) {
    const acknowledge = vi.fn(async (_reason?: string) => {});
    await deliverForward(forward, {
      now,
      blocked: null,
      alreadyDelivered: async () => committed,
      send: async () => false,
      acknowledge,
    });
    if (reason === null) expect(acknowledge).not.toHaveBeenCalled();
    else if (reason) expect(acknowledge).toHaveBeenCalledWith(reason);
    else expect(acknowledge).toHaveBeenCalledExactlyOnceWith();
  }
});

it("recovers success-before-ack even when the member now has a request or is archived/settled", async () => {
  for (const blocked of [
    "Thread has an approval pending",
    "Thread has a question pending",
    "Thread was archived",
    "Thread is settled",
  ]) {
    const send = vi.fn(async () => true),
      acknowledge = vi.fn(async (_reason?: string) => {});
    await deliverForward(forward, {
      blocked,
      send,
      alreadyDelivered: async () => true,
      acknowledge,
    });
    expect(send).not.toHaveBeenCalled();
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith();
  }
});
