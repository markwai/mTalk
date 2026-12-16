import { it, expect } from "vite-plus/test";
import { EnvironmentId, ThreadId, WorkstreamThread } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { gatherThreadHits, gatherIneligibleReason } from "./gather";
import { makeThreadFixture } from "../../test-fixtures";
import { workstreamThread } from "./model";
const environmentId = EnvironmentId.make("machine");
const decodeWorkstreamThread = Schema.decodeSync(WorkstreamThread);
function thread(id: string) {
  const shell = makeThreadFixture({ environmentId, id: ThreadId.make(id) });
  return {
    shell,
    thread: decodeWorkstreamThread(workstreamThread(shell, [], [], [], 0, new Set(), [shell])),
  };
}
it("counts only unique movable thread hits, including fleet hits whose local shell is loaded", () => {
  const a = thread("a"),
    b = thread("b"),
    c = thread("c");
  const refs = [
    a.thread,
    a.thread,
    b.thread,
    c.thread,
    { environmentId, threadId: ThreadId.make("unknown") },
  ];
  expect(
    gatherThreadHits(
      refs,
      [a.thread, { ...b.thread, scheduled: true }, { ...c.thread, automaticEligible: false }],
      [a.shell, b.shell, c.shell],
    ).map((t) => t.threadId),
  ).toEqual([a.thread.threadId]);
});
it("keeps all six ineligible kinds visible with a reason", () => {
  const a = thread("a");
  expect(gatherIneligibleReason(a.thread, { ...a.shell, archivedAt: "2026-12-08" })).toBe(
    "Archived",
  );
  expect(gatherIneligibleReason({ ...a.thread, scheduled: true }, a.shell)).toBe("Scheduled");
  expect(
    gatherIneligibleReason(a.thread, {
      ...a.shell,
      lineage: {
        ...a.shell.lineage,
        parentThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent",
      },
    }),
  ).toBe("Subagent");
  expect(
    gatherIneligibleReason(a.thread, {
      ...a.shell,
      lineage: { ...a.shell.lineage, sideChat: true },
    }),
  ).toBe("Side chat");
  expect(
    gatherIneligibleReason(a.thread, {
      ...a.shell,
      delegatedFrom: { environmentId, threadId: ThreadId.make("parent"), title: "Parent" },
    }),
  ).toBe("Delegated");
  expect(
    gatherIneligibleReason(a.thread, {
      ...a.shell,
      workflowRun: { environmentId, runId: "run", workflow: "workflow", step: "step" },
    }),
  ).toBe("Workflow run");
  expect(gatherIneligibleReason({ ...a.thread, excluded: true })).toBe("Unavailable thread");
  expect(gatherIneligibleReason({ ...a.thread, tags: ["ws-lead:Goal"] })).toBe("Workstream chat");
});
