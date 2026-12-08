import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { handlersLayer } from "./WorkstreamMcpToolkit.ts";
import { describe, it, expect } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { EnvironmentId, ThreadId, MessageId } from "@t3tools/contracts";
import { ForwardParameters } from "./WorkstreamMcpToolkit.ts";
import { forwardSourceMessage } from "./chatRules.ts";
import { WorkstreamDb } from "./WorkstreamDb.ts";
const environmentId = EnvironmentId.make("machine");
const threadId = ThreadId.make("member");
const leadThreadId = ThreadId.make("lead");
const sourceMessageId = MessageId.make("message");
describe("workstream forwarding", () => {
  it.effect(
    "builds the caller-only toolkit handler layer without exposing it to external MCP clients",
    () => Effect.scoped(Layer.build(McpToolAccess.HandlersLayer.layer(handlersLayer))),
  );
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
      creationSource: "web",
      text: "  Exact words\nwith whitespace  ",
    };
    expect(forwardSourceMessage(source, leadThreadId)).toBe(source);
    for (const message of [
      undefined,
      ...[
        "scheduledTaskId",
        "notification",
        "delegatedCompletion",
        "idleCompaction",
        "workflowScript",
      ].map((key) => ({ ...source, [key]: {} })),
      ...[undefined, "server", "mcp", "provider", "unknown"].map((creationSource) => ({
        ...source,
        creationSource,
      })),
      { ...source, id: "async-answer:request" },
      { ...source, createdBy: "agent" },
      { ...source, role: "assistant" },
      { ...source, threadId: ThreadId.make("another-thread") },
      { ...source, senderThreadId: "agent" },
      { ...source, linkedSender: {} },
      { ...source, context: { guest: {} } },
    ])
      expect(() => forwardSourceMessage(message, leadThreadId)).toThrow();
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
      expect(db.forwards(undefined, page.at(-1)?.sequence)).toHaveLength(1);
      db.rename("Goal", "Renamed");
      expect(db.snapshot("Goal")).toBeNull();
      expect(db.snapshot("Renamed")?.leadThreadId).toBe(leadThreadId);
      expect(() => db.replaceLead("Goal", leadThreadId, ThreadId.make("stale"))).toThrow();
      expect(db.lead("Goal")).toBeNull();
    } finally {
      db.close();
    }
  });
  it("orders by insertion rather than dedupe id and preserves terminal failures and expiry", () => {
    const db = new WorkstreamDb(":memory:");
    try {
      const item = {
        leadThreadId,
        environmentId,
        threadId,
        sourceMessageId,
        text: "exact",
        attachments: [],
      };
      db.enqueue({ ...item, id: "z" }, 100);
      db.enqueue({ ...item, id: "a" }, 200);
      expect(db.forwards().map((f) => f.id)).toEqual(["z", "a"]);
      expect(db.forwards(undefined, db.forwards()[0]!.sequence).map((f) => f.id)).toEqual(["a"]);
      db.acknowledge("z", "Thread is settled");
      db.acknowledge("z");
      expect(db.forwards("z")[0]).toMatchObject({
        status: "failed",
        reason: "Thread is settled",
        createdAt: 100,
      });
      expect(db.forwards("a", 0, 600200)[0]).toMatchObject({
        status: "failed",
        reason: "Connection unavailable for 10 minutes",
      });
      expect(db.forwards()).toEqual([]);
      expect(db.failures(leadThreadId)).toHaveLength(2);
    } finally {
      db.close();
    }
  });
  it("caps large snapshots at storage rather than rejecting the page", () => {
    const db = new WorkstreamDb(":memory:");
    try {
      const member = {
        environmentId,
        threadId,
        title: "Member",
        machine: "Local",
        projectId: null,
        state: "idle",
        lastUser: "",
        lastAssistant: "",
        reachable: true,
      };
      db.saveSnapshot({
        name: "Goal",
        leadThreadId,
        goal: "",
        members: Array.from({ length: 301 }, () => member),
      });
      expect(db.snapshot("Goal")?.members).toHaveLength(300);
    } finally {
      db.close();
    }
  });
});
