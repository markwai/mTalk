import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { handlersLayer } from "./WorkstreamMcpToolkit.ts";
import { describe, it, expect } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { EnvironmentId, ThreadId, MessageId } from "@t3tools/contracts";
import { ForwardParameters } from "./WorkstreamMcpToolkit.ts";
import { forwardSourceMessage, canForwardNewMember } from "./chatRules.ts";
import { WorkstreamDb } from "./WorkstreamDb.ts";
const environmentId = EnvironmentId.make("machine");
const threadId = ThreadId.make("member");
const leadThreadId = ThreadId.make("lead");
const sourceMessageId = MessageId.make("message");
describe("workstream forwarding", () => {
  it("builds the caller-only toolkit handler layer without exposing it to external MCP clients", async () => {
    await Effect.runPromise(
      Effect.scoped(Layer.build(McpToolAccess.HandlersLayer.layer(handlersLayer))),
    );
  });
  it("refuses free text with or without a source id", () => {
    const decode = Schema.decodeUnknownSync(ForwardParameters);
    expect(() =>
      decode({ targetEnvironmentId: environmentId, threadId, text: "invented" }),
    ).toThrow();
    expect(() =>
      decode({
        targetEnvironmentId: environmentId,
        threadId,
        sourceMessageId,
        message: "invented",
      }),
    ).toThrow();
  });
  it("refuses agent and guest authorship; a missing message in this lead cannot name another thread's message", () => {
    const source = {
      threadId: leadThreadId,
      role: "user",
      createdBy: "user",
      text: "  Exact words\nwith whitespace  ",
    };
    expect(forwardSourceMessage(source, leadThreadId)).toBe(source);
    for (const message of [
      undefined,
      { ...source, createdBy: "agent" },
      { ...source, role: "assistant" },
      { ...source, threadId: ThreadId.make("another-thread") },
      { ...source, senderThreadId: "agent" },
      { ...source, linkedSender: {} },
      { ...source, context: { guest: {} } },
    ])
      expect(() => forwardSourceMessage(message, leadThreadId)).toThrow();
  });
  it("does not treat historical launch ownership as membership after move, remove, or a pending approval", () => {
    expect(canForwardNewMember("Goal", [], false)).toBe(true);
    expect(canForwardNewMember("Goal", ["ws:Goal"], false)).toBe(true);
    for (const tags of [["ws:Other"], ["ws:-"], ["ws~:Other"], ["ws-lead:Other"]])
      expect(canForwardNewMember("Goal", tags, false)).toBe(false);
    expect(canForwardNewMember("Goal", [], true)).toBe(false);
  });
  it("elects one canonical lead when two first-send requests race and stale snapshots arrive", () => {
    const db = new WorkstreamDb(":memory:");
    try {
      const other = ThreadId.make("other-lead");
      db.saveSnapshot({ name: "Goal", leadThreadId, goal: "", members: [] });
      expect(db.claimLead("Goal", leadThreadId)).toBe(leadThreadId);
      db.saveSnapshot({ name: "Goal", leadThreadId: other, goal: "", members: [] });
      expect(db.claimLead("Goal", other)).toBe(leadThreadId);
      expect(db.snapshot("Goal")?.leadThreadId).toBe(leadThreadId);
    } finally {
      db.close();
    }
  });
  it("persists snapshots and replay-safe outbox receipts separately from the main database", () => {
    const db = new WorkstreamDb(":memory:");
    try {
      db.saveSnapshot({ name: "Goal", leadThreadId, goal: "Ship", members: [] });
      const forward = {
        id: "stable",
        environmentId,
        threadId,
        leadThreadId,
        sourceMessageId,
        text: "exact",
        attachments: [],
      };
      db.enqueue(forward);
      db.enqueue(forward);
      expect(db.forwards()).toHaveLength(1);
      db.acknowledge(forward.id);
      expect(db.forwards()).toEqual([]);
      expect(db.forwards(forward.id)[0]).toMatchObject({ ...forward, delivered: true });
      for (let n = 0; n < 101; n++)
        db.enqueue({ ...forward, id: `blocked:${String(n).padStart(3, "0")}` });
      const page = db.forwards();
      expect(page).toHaveLength(100);
      expect(db.forwards(undefined, page.at(-1)?.id)).toHaveLength(1);
      db.rename("Goal", "Renamed");
      expect(db.snapshot("Goal")).toBeNull();
      expect(db.snapshot("Renamed")?.leadThreadId).toBe(leadThreadId);
    } finally {
      db.close();
    }
  });
});
