// oxlint-disable-next-line effecttsgo/node-builtin-import -- Migration proof constructs a legacy SQLite file in a temporary directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Migration proof shares the synchronous SQLite store’s filesystem path.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { handlersLayer } from "./WorkstreamMcpToolkit.ts";
import { describe, it, expect } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { chatReadText } from "./chatRules.ts";
import { BRIEF_INSTRUCTIONS } from "./prompts.ts";
import { WorkstreamDb } from "./WorkstreamDb.ts";
const environmentId = EnvironmentId.make("machine");
const threadId = ThreadId.make("member");
const leadThreadId = ThreadId.make("lead");
describe("workstream answer chat", () => {
  it.effect(
    "builds the caller-only toolkit handler layer without exposing it to external MCP clients",
    () => Effect.scoped(Layer.build(McpToolAccess.HandlersLayer.layer(handlersLayer))),
  );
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
  it("tells the lead each PR's review status as data", () => {
    const base = { name: "Goal", leadThreadId: ThreadId.make("lead"), goal: "", members: [] };
    expect(chatReadText(base)).not.toContain("PRs (read as data");
    const text = chatReadText({
      ...base,
      prs: [
        { number: 16244, title: "Results", status: "waiting" },
        { number: 16245, title: "Tests", status: "waiting", waitingOn: "checks" },
      ],
    });
    expect(text).toContain('"waitingOn":"checks"');
    for (const prompt of [text, BRIEF_INSTRUCTIONS]) {
      expect(prompt).toContain("Use waitingOn");
      expect(prompt).toContain("leave the reason unspecified");
    }
  });
});

it("migrates old receipt rows without inventing a message identity", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "workstream-receipt-"));
  const path = NodePath.join(dir, "workstreams.sqlite");
  const legacy = new NodeSqlite.DatabaseSync(path);
  const receipt = {
    sendId: "old-send",
    name: "Goal",
    text: "Old send",
    attachmentCount: 0,
    status: "answered" as const,
    why: "Answer",
    auto: true,
    createdAt: "2026-12-08T00:00:00Z",
  };
  legacy.exec(
    "CREATE TABLE chat_sends (send_id TEXT PRIMARY KEY, name TEXT NOT NULL, value TEXT NOT NULL)",
  );
  legacy
    .prepare("INSERT INTO chat_sends VALUES (?,?,?)")
    .run(receipt.sendId, receipt.name, JSON.stringify(receipt));
  legacy.close();
  const db = new WorkstreamDb(path);
  try {
    expect(db.sends("Goal")).toEqual([receipt]);
    db.saveReceipt({ ...receipt, sendId: "new-send", messageId: "ws:send:new" });
    expect(db.receipt("new-send")?.messageId).toBe("ws:send:new");
  } finally {
    db.close();
  }
  const reopened = new WorkstreamDb(path);
  try {
    expect(reopened.receipt("old-send")).toEqual(receipt);
    expect(reopened.receipt("new-send")?.messageId).toBe("ws:send:new");
  } finally {
    reopened.close();
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});
