import {
  workstreamSendPayload,
  recoveredWorkstreamSend,
  workstreamReceiptAnswer,
  recoverPendingSend,
  movePendingSend,
  workstreamSendIdentity,
} from "./chatState.logic";
import { it, expect, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId, ProviderInstanceId, RunId, MessageId } from "@t3tools/contracts";
import { pruneWorkstreamTabs } from "./chatState.logic";
import { dictionary } from "./dictionary";
import { threadKey } from "@t3tools/client-runtime/mtalk/workstreams";

it("prunes unknown and authoritative missing, archived or removed members, preserving offline and loading tabs", () => {
  const local = EnvironmentId.make("local"),
    offline = EnvironmentId.make("offline"),
    loading = EnvironmentId.make("loading");
  const tab = (machine: string, thread: string) => ({
    environmentId: EnvironmentId.make(machine),
    threadId: ThreadId.make(thread),
  });
  const tabs = [
    tab("unknown", "x"),
    tab("local", "missing"),
    tab("local", "archived"),
    tab("local", "moved"),
    tab("local", "member"),
    tab("offline", "x"),
    tab("loading", "x"),
  ];
  const machines = new Map([
    [local, { connection: { phase: "connected" } }],
    [offline, { connection: { phase: "offline" } }],
    [loading, { connection: { phase: "connected" } }],
  ]);
  expect(
    pruneWorkstreamTabs(tabs, machines, new Set([local]), [
      tabs[4]!,
      { ...tabs[2]!, archivedAt: "yesterday" },
    ]),
  ).toEqual(tabs.slice(4));
});

it.each(["toString", "constructor"])(
  "keeps every name-keyed draft dictionary null-prototype for %s",
  (name) => {
    for (const value of [[], "member", "my draft", ["dismissed"]]) {
      const initial = dictionary<unknown>();
      expect(initial[name]).toBeUndefined();
      const updated = dictionary<unknown>(initial, { [name]: value });
      expect(Object.getPrototypeOf(updated)).toBeNull();
      expect(updated[name]).toBe(value);
      const renamed = dictionary(updated);
      renamed.other = renamed[name];
      delete renamed[name];
      expect(Object.getPrototypeOf(renamed)).toBeNull();
      expect(renamed.other).toBe(value);
      expect(renamed[name]).toBeUndefined();
    }
  },
);
it("keeps a tab the user opened this session even when the thread isn't a member", () => {
  const local = EnvironmentId.make("local");
  const tab = { environmentId: local, threadId: ThreadId.make("linked") };
  const machines = new Map([[local, { connection: { phase: "connected" } }]]);
  expect(pruneWorkstreamTabs([tab], machines, new Set([local]), [])).toEqual([]);
  expect(
    pruneWorkstreamTabs([tab], machines, new Set([local]), [], new Set([threadKey(tab)])),
  ).toEqual([tab]);
});

it("keeps unresolved retries stable across reuploads, reloads and loaded thread settings", () => {
  const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "model" };
  const message = {
    environmentId: EnvironmentId.make("A"),
    text: "Send once",
    attachments: [
      { type: "image" as const, name: "image.png", mimeType: "image/png", sizeBytes: 100 },
    ],
    target: { type: "auto" as const },
    modelSelection,
    runtimeMode: "full-access" as const,
    pending: null,
  };
  const first = workstreamSendPayload(message, () => "first");
  expect(first.runtimeMode).toBe("full-access");
  const reloaded = JSON.parse(JSON.stringify(first.identity));
  const reuploaded = {
    ...message,
    attachments: message.attachments.map((attachment) => ({ ...attachment, id: "reuploaded-id" })),
    pending: reloaded,
  };
  expect(workstreamSendPayload(reuploaded, () => "duplicate").identity).toEqual(first.identity);
  expect(
    workstreamSendPayload({ ...message, pending: reloaded, text: "Another send" }, () => "second")
      .identity.sendId,
  ).toBe("second");
  const recovered = recoveredWorkstreamSend(reloaded);
  expect(
    workstreamSendPayload({ ...message, attachments: [], pending: recovered }, () => "duplicate")
      .identity.sendId,
  ).toBe("first");
  expect(
    workstreamSendPayload({ ...message, pending: recovered }, () => "duplicate").identity.sendId,
  ).toBe("first");
  const thread = {
    type: "thread" as const,
    threadId: ThreadId.make("member"),
    loadedModel: modelSelection,
    loadedRuntimeMode: "full-access" as const,
  };
  const unchanged = workstreamSendPayload({ ...message, target: thread }, () => "thread");
  expect(unchanged.modelSelection).toBeUndefined();
  expect(unchanged.runtimeMode).toBeUndefined();
  expect(unchanged.target).toMatchObject({ expectedRuntimeMode: "full-access" });
  const changed = workstreamSendPayload(
    {
      ...message,
      target: thread,
      modelSelection: { ...modelSelection, model: "changed" },
      runtimeMode: "approval-required",
    },
    () => "changed",
  );
  expect(changed.modelSelection?.model).toBe("changed");
  expect(changed.runtimeMode).toBe("approval-required");
  expect(changed.target).toMatchObject({ expectedRuntimeMode: "full-access" });
  const reselected = workstreamSendPayload(
    {
      ...message,
      pending: unchanged.identity,
      target: { ...thread, loadedRuntimeMode: "approval-required" },
      runtimeMode: "approval-required",
    },
    () => "duplicate",
  );
  expect(reselected.identity).toEqual(unchanged.identity);
  expect(reselected.target).toMatchObject({ expectedRuntimeMode: "approval-required" });
  expect(reselected.runtimeMode).toBeUndefined();
  expect(
    workstreamSendPayload(
      {
        ...message,
        target: thread,
        leadThreadId: thread.threadId,
        runtimeMode: "approval-required",
      },
      () => "lead",
    ).runtimeMode,
  ).toBeUndefined();
  expect(
    workstreamSendPayload(
      { ...message, target: { type: "new" }, runtimeMode: "approval-required" },
      () => "new",
    ).runtimeMode,
  ).toBe("approval-required");
});

it("scopes pending and pre-upload identities to the sending machine for every target", () => {
  const environmentId = EnvironmentId.make("A");
  const other = EnvironmentId.make("B");
  for (const target of [
    { type: "auto" },
    { type: "lead" },
    { type: "new" },
    { type: "thread", threadId: ThreadId.make("member") },
  ] as const) {
    const message = { environmentId, target, text: "Ship it", attachments: [], pending: null };
    const pending = workstreamSendIdentity(message, () => "first");
    const moved = { ...message, environmentId: other, pending };
    const fresh = workstreamSendIdentity(moved, () => "second");
    expect(fresh.key).not.toBe(pending.key);
    expect(fresh).toMatchObject({ environmentId: other, sendId: "second" });
    expect(
      workstreamSendPayload(
        {
          ...moved,
          previewIdentity: pending,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
          runtimeMode: "full-access",
        },
        () => "second",
      ).identity,
    ).toEqual(fresh);
  }
});

it("persists pending sends rather than dropping them in partialize", async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  });
  const { useWorkstreamDrafts } = await import("./actionState");
  const state = useWorkstreamDrafts.getState();
  const pendingSends = {
    Goal: workstreamSendIdentity(
      {
        environmentId: EnvironmentId.make("A"),
        pending: null,
        target: { type: "auto" },
        text: "Retry",
        attachments: [],
      },
      () => "same-send",
    ),
  };
  expect(
    useWorkstreamDrafts.persist.getOptions().partialize?.({ ...state, pendingSends }),
  ).toMatchObject({ pendingSends });
  vi.unstubAllGlobals();
});

it("shows only a receipt's own successful answer and hides it when a newer run arrives", () => {
  const run = {
    id: RunId.make("answer"),
    userMessageId: MessageId.make("ws:send:answer"),
    status: "completed" as const,
    ordinal: 1,
  };
  const projection = {
    runs: [run],
    messages: [
      {
        id: MessageId.make("ws:send:steered"),
        runId: run.id,
        role: "user" as const,
        streaming: false,
        text: "Steer this",
      },
      {
        id: MessageId.make("assistant:1"),
        runId: run.id,
        role: "assistant" as const,
        streaming: false,
        text: "This send's answer",
      },
    ],
  };
  expect(workstreamReceiptAnswer(projection, run.userMessageId)).toBe("This send's answer");
  expect(workstreamReceiptAnswer(projection, "ws:send:steered")).toBe("This send's answer");
  expect(workstreamReceiptAnswer(projection, "older-send")).toBe("");
  expect(workstreamReceiptAnswer(projection, undefined)).toBe("");
  for (const status of ["failed", "running", "queued", "completed"] as const) {
    const newer = {
      ...run,
      id: RunId.make("newer"),
      userMessageId: MessageId.make("ws:send:newer"),
      status,
      ordinal: 2,
    };
    expect(workstreamReceiptAnswer({ ...projection, runs: [run, newer] }, run.userMessageId)).toBe(
      "",
    );
    expect(
      workstreamReceiptAnswer({ ...projection, runs: [run, newer] }, newer.userMessageId),
    ).toBe("");
  }
  expect(
    workstreamReceiptAnswer(
      { ...projection, runs: [{ ...run, status: "failed" }] },
      run.userMessageId,
    ),
  ).toBe("");
});

it("recovers an unresolved send after a reload without delivering it twice", () => {
  const environmentId = EnvironmentId.make("A");
  const pending = workstreamSendIdentity(
    {
      environmentId,
      pending: null,
      target: { type: "auto" },
      text: "Ship it",
      attachments: [{ type: "image", name: "shot.png", mimeType: "image/png", sizeBytes: 10 }],
    },
    () => "s1",
  );
  const base = { environmentId, pending, receipts: [], inFlight: false, composerText: "" };
  const other = EnvironmentId.make("B");
  const receipts = [{ sendId: "s1", status: "delivered" }];
  expect(recoverPendingSend({ ...base, environmentId: other, receipts })).toEqual({
    action: "skip",
  });
  expect(recoverPendingSend({ ...base, environmentId: other })).toEqual({ action: "skip" });
  expect(recoverPendingSend({ ...base, inFlight: true })).toEqual({ action: "skip" });
  expect(
    recoverPendingSend({ ...base, receipts: [{ sendId: "s1", status: "delivered" }] }),
  ).toEqual({ action: "clear", lostAttachments: false });
  expect(recoverPendingSend({ ...base, receipts: [{ sendId: "s1", status: "refused" }] })).toEqual({
    action: "clear",
    restoreText: "Ship it",
    lostAttachments: true,
  });
  const kept = recoverPendingSend(base);
  expect(kept).toMatchObject({ action: "keep", restoreText: "Ship it", lostAttachments: true });
  expect(kept.action === "keep" && kept.pending.sendId).toBe("s1");
  expect(recoverPendingSend({ ...base, composerText: "Ship it" })).toMatchObject({
    action: "keep",
    lostAttachments: false,
  });
  expect(recoverPendingSend({ ...base, composerText: "Something else" })).toEqual({
    action: "skip",
  });
  expect(recoverPendingSend({ ...base, composerAttachmentCount: 1 })).toMatchObject({
    action: "keep",
    lostAttachments: false,
  });
});

it("requires a deliberate move for an unknown origin and preserves the full pending text", () => {
  const environmentId = EnvironmentId.make("B");
  const message = {
    environmentId,
    pending: null,
    target: { type: "new" as const },
    text: "Full message ".repeat(100),
    attachments: [],
  };
  const original = workstreamSendIdentity(
    { ...message, environmentId: EnvironmentId.make("A") },
    () => "first",
  );
  const legacy = JSON.parse(JSON.stringify(original));
  delete legacy.environmentId;
  const key = JSON.parse(legacy.key);
  delete key.environmentId;
  legacy.key = JSON.stringify(key);
  for (const pending of [legacy, original]) {
    expect(
      recoverPendingSend({
        environmentId,
        pending,
        receipts: [{ sendId: "first", status: "refused" }],
        inFlight: false,
        composerText: "",
      }),
    ).toEqual({ action: "skip" });
    expect(workstreamSendIdentity({ ...message, pending }, () => "fresh").sendId).toBe("fresh");
    expect(movePendingSend(pending, environmentId, "")).toEqual({
      pending: null,
      text: message.text,
    });
    expect(movePendingSend(pending, environmentId, message.text).text).toBe(message.text);
    expect(movePendingSend(pending, environmentId, "New draft").text).toBe(
      `New draft\n\n${message.text}`,
    );
  }
  expect(movePendingSend(original, EnvironmentId.make("A"), "")).toEqual({
    pending: original,
    text: "",
  });
});

it("gives an image-only send the same identity before upload and at dispatch", () => {
  const attachments = [
    { type: "image" as const, name: "shot.png", mimeType: "image/png", sizeBytes: 10 },
  ];
  const preview = workstreamSendIdentity(
    {
      environmentId: EnvironmentId.make("A"),
      pending: null,
      target: { type: "auto" },
      text: "",
      attachments,
    },
    () => "first",
  );
  // Dispatch text can differ from the preview's (the attachment-only prompt); the id must not.
  const dispatch = workstreamSendPayload(
    {
      environmentId: EnvironmentId.make("A"),
      pending: preview,
      previewIdentity: preview,
      target: { type: "auto" },
      text: "[User attached one or more files]",
      attachments,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
      runtimeMode: "full-access",
    },
    () => "second",
  );
  expect(dispatch.identity.sendId).toBe("first");
});
