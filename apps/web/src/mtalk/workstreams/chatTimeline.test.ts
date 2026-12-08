import { it, expect } from "vite-plus/test";
import { hideLeadSetup } from "./chatTimeline";
it("hides the whole setup run even when its Ready reply follows the queued first owner message", () => {
  const setup = {
    item: { type: "user_message", messageId: "ws:instructions:lead", runId: "setup" },
  };
  const owner = { item: { type: "user_message", messageId: "original", runId: "task" } };
  const ready = { item: { type: "assistant_message", messageId: "ready", runId: "setup" } };
  const answer = { item: { type: "assistant_message", messageId: "answer", runId: "task" } };
  const timeline = [setup, owner, ready, answer];
  const visible = hideLeadSetup(timeline);
  expect(visible).toEqual([owner, answer]);
  expect(hideLeadSetup(timeline)).toBe(visible);
  const ordinary = [owner, answer];
  expect(hideLeadSetup(ordinary)).toBe(ordinary);
});
