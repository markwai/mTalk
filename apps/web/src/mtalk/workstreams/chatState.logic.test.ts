import { workstreamSendIdentity } from "./chatState.logic";
import { it, expect } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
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

it("reuses a persisted unresolved send after reload and replaces it only for changed content", () => {
  const message = { text: "Send once", attachments: [{ id: "image" }], target: { type: "auto" } };
  const first = workstreamSendIdentity(null, message, () => "first");
  const reloaded = JSON.parse(JSON.stringify(first));
  expect(workstreamSendIdentity(reloaded, message, () => "duplicate")).toEqual(first);
  expect(
    workstreamSendIdentity(reloaded, { ...message, text: "Another send" }, () => "second").sendId,
  ).toBe("second");
  expect(workstreamSendIdentity(null, message, () => "after-receipt").sendId).toBe("after-receipt");
});
