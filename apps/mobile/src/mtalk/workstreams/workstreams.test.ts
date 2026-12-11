import { hideLeadSetup } from "@t3tools/client-runtime/mtalk/workstreamChatState";
import { dictionary } from "@t3tools/client-runtime/mtalk/workstreamModel";
import { groupWorkstreams, validWorkstreamName } from "@t3tools/client-runtime/mtalk/workstreams";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type WorkstreamSendReceipt,
  type WorkstreamThread,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("gt-react-native", () => ({
  useGT: () => (strings: TemplateStringsArray) => strings.join(""),
}));
vi.mock("../../connection/runtime", () => ({
  connectionAtomRuntime: {},
}));
vi.mock("@t3tools/client-runtime/mtalk/workstreamRpc", () => ({
  createWorkstreamCommands: () => ({}),
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ presentationById: new Map(), isReady: true }),
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: Atom.make({ _tag: "Initial", waiting: false }),
  saveMobilePreferences: {},
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: {
    presentationsAtom: Atom.make(new Map()),
  },
}));
vi.mock("../../state/projects", () => ({
  environmentProjects: {
    projectsAtom: Atom.make([]),
  },
}));
vi.mock("../../state/pull-request-observations", () => ({
  pullRequestObservationKey: () => "",
  pullRequestObservationsAtom: Atom.make(new Map()),
}));
vi.mock("../../state/session", () => ({
  environmentSession: {
    sessionStateAtom: () => Atom.make(null),
  },
  sessionHasScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: {
    quietThreadShellsAtom: Atom.make([]),
    hiddenThreadKeysAtom: Atom.make(new Set<string>()),
  },
}));

import { appAtomRegistry } from "../../state/atom-registry";
import {
  MAX_SNAPSHOT_MEMBERS,
  buildWorkstreamSnapshotMembers,
  createWorkstreamSyncQueue,
  isExcludedWorkstreamShell,
  mergeWorkstreamReceipts,
  nextWorkstreamWakeupDelayMs,
  resolveWorkstreamMainProjectId,
  shellSyncSignature,
  workstreamPendingSendKey,
} from "./logic";
import { updateWorkstreamComposerDraft, updateWorkstreamStore, workstreamsDataAtom } from "./state";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const ENV_C = EnvironmentId.make("env-c");
const PROJ_1 = ProjectId.make("proj-1");
const PROJ_2 = ProjectId.make("proj-2");
const PROJ_SCRATCH = ProjectId.make("proj-scratch");

function makeThread(
  overrides: Omit<Partial<WorkstreamThread>, "threadId"> & {
    readonly threadId: string;
    readonly environmentId?: EnvironmentId;
  },
): WorkstreamThread {
  const { threadId, environmentId, ...rest } = overrides;
  return {
    environmentId: environmentId ?? ENV_A,
    threadId: ThreadId.make(threadId),
    title: "Thread",
    project: "mTalk",
    repository: "markwai/mTalk",
    defaultBranch: null,
    branch: null,
    worktreePath: null,
    tags: ["ws:Alpha"],
    personal: false,
    excluded: false,
    movedAway: false,
    scheduled: false,
    settledAt: null,
    updatedAt: "2026-12-10T10:00:00.000Z",
    snoozed: false,
    waiting: false,
    reply: false,
    working: false,
    failed: false,
    interrupted: false,
    plan: false,
    pullRequests: [],
    messageCount: 2,
    latestMessageId: "msg-1",
    finished: false,
    automaticEligible: true,
    ...rest,
  };
}

function makeReceipt(
  overrides: Partial<WorkstreamSendReceipt> & { sendId: string; createdAt: string },
): WorkstreamSendReceipt {
  return {
    sendId: overrides.sendId,
    name: overrides.name ?? "Alpha",
    text: overrides.text ?? "hello",
    attachmentCount: overrides.attachmentCount ?? 0,
    auto: overrides.auto ?? true,
    status: overrides.status ?? "delivered",
    createdAt: overrides.createdAt,
    why: overrides.why ?? "",
    ...(overrides.title ? { title: overrides.title } : {}),
    ...(overrides.environmentId ? { environmentId: overrides.environmentId } : {}),
    ...(overrides.threadId ? { threadId: overrides.threadId } : {}),
  };
}

describe("mobile workstream logic", () => {
  it("merges receipts newest-first, deduplicates by sendId, and preserves reference when unchanged", () => {
    const r1 = makeReceipt({ sendId: "s1", createdAt: "2026-12-10T10:00:00.000Z" });
    const r2 = makeReceipt({ sendId: "s2", createdAt: "2026-12-10T10:05:00.000Z" });
    const merged = mergeWorkstreamReceipts([r1], [r2]);
    expect(merged.map((r) => r.sendId)).toEqual(["s2", "s1"]);

    // Identical incoming receipts must return the exact prior array to prevent store write loops.
    const unchanged = mergeWorkstreamReceipts(merged, [
      makeReceipt({ sendId: "s2", createdAt: "2026-12-10T10:05:00.000Z" }),
      makeReceipt({ sendId: "s1", createdAt: "2026-12-10T10:00:00.000Z" }),
    ]);
    expect(unchanged).toBe(merged);
  });

  it("picks the most common member project on the target machine and returns null when none exist", () => {
    const t1 = makeThread({ threadId: "t1", environmentId: ENV_A });
    const t2 = makeThread({ threadId: "t2", environmentId: ENV_A });
    const t3 = makeThread({ threadId: "t3", environmentId: ENV_A });
    const shells = [
      { environmentId: ENV_A, id: ThreadId.make("t1"), projectId: PROJ_1 },
      { environmentId: ENV_A, id: ThreadId.make("t2"), projectId: PROJ_2 },
      { environmentId: ENV_A, id: ThreadId.make("t3"), projectId: PROJ_2 },
    ];
    const projects = [
      { environmentId: ENV_A, id: PROJ_1 },
      { environmentId: ENV_A, id: PROJ_2 },
      { environmentId: ENV_B, id: PROJ_1 },
      { environmentId: ENV_B, id: PROJ_SCRATCH },
    ];

    expect(
      resolveWorkstreamMainProjectId({
        machine: ENV_A,
        workstream: { threads: [t1, t2, t3] },
        shells,
        projects,
      }),
    ).toBe(PROJ_2);

    // No workstream members on ENV_B -> must return null (caller uses scratch), never random PROJ_1.
    expect(
      resolveWorkstreamMainProjectId({
        machine: ENV_B,
        workstream: { threads: [t1, t2, t3] },
        shells,
        projects,
      }),
    ).toBeNull();
  });

  it("bounds snapshot members at 300 and marks only local or peer-linked operable connected Macs reachable", () => {
    const localThread = makeThread({ threadId: "local", environmentId: ENV_A });
    const linkedThread = makeThread({ threadId: "linked", environmentId: ENV_B });
    const unlinkedThread = makeThread({ threadId: "unlinked", environmentId: ENV_C });
    const readOnlyLinked = makeThread({
      threadId: "ro-linked",
      environmentId: ENV_B,
      automaticEligible: false,
    });
    const scheduled = makeThread({ threadId: "sched", environmentId: ENV_A, scheduled: true });

    const members = buildWorkstreamSnapshotMembers({
      workstream: {
        threads: [localThread, linkedThread, unlinkedThread, readOnlyLinked, scheduled],
      },
      machine: ENV_A,
      shells: [],
      digests: [],
      machineLabel: (id) => `Mac-${id}`,
      isConnected: () => true,
      linkedIds: new Set([ENV_B]),
    });

    expect(members.map((m) => [m.threadId, m.reachable])).toEqual([
      [ThreadId.make("local"), true],
      [ThreadId.make("linked"), true],
      [ThreadId.make("unlinked"), false],
      [ThreadId.make("ro-linked"), false],
    ]);

    const manyThreads = Array.from({ length: MAX_SNAPSHOT_MEMBERS + 25 }, (_, i) =>
      makeThread({ threadId: `t-${i}` }),
    );
    const capped = buildWorkstreamSnapshotMembers({
      workstream: { threads: manyThreads },
      machine: ENV_A,
      shells: [],
      digests: [],
      machineLabel: () => "Mac",
      isConnected: () => true,
      linkedIds: new Set(),
    });
    expect(capped).toHaveLength(MAX_SNAPSHOT_MEMBERS);
  });

  it("scopes pending send idempotency keys by workstream and machine", () => {
    const keyA = workstreamPendingSendKey({
      workstreamName: "Alpha",
      machine: ENV_A,
      target: { type: "auto" },
      text: "yes",
    });
    const keyB = workstreamPendingSendKey({
      workstreamName: "Beta",
      machine: ENV_A,
      target: { type: "auto" },
      text: "yes",
    });
    const keyOtherMac = workstreamPendingSendKey({
      workstreamName: "Alpha",
      machine: ENV_B,
      target: { type: "auto" },
      text: "yes",
    });
    expect(keyA).not.toBe(keyB);
    expect(keyA).not.toBe(keyOtherMac);
  });

  it("excludes lead, archived, delegated, subagent, sidechat, and workflow shells and invalidates signatures on turn completion", () => {
    const baseShell = {
      environmentId: ENV_A,
      id: ThreadId.make("t1"),
      title: "Fix bug",
      archivedAt: null,
      deletedAt: null,
      delegatedFrom: null,
      workflowRun: null,
      handoff: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: ThreadId.make("t1"),
      },
      settledAt: null,
      hasActionableProposedPlan: false,
      latestUserAuthoredMessageAt: "2026-12-10T10:00:00.000Z",
      latestUserMessageAt: "2026-12-10T10:00:00.000Z",
      latestRun: { status: "running", completedAt: null },
      source: { tags: ["ws:Alpha"], pendingRuntimeRequest: null },
    } as unknown as EnvironmentThreadShell;

    expect(isExcludedWorkstreamShell(baseShell)).toBe(false);
    expect(
      isExcludedWorkstreamShell({
        ...baseShell,
        source: { ...baseShell.source, tags: ["ws-lead:Alpha"] },
      } as unknown as EnvironmentThreadShell),
    ).toBe(true);
    expect(
      isExcludedWorkstreamShell({
        ...baseShell,
        lineage: {
          parentThreadId: ThreadId.make("p"),
          relationshipToParent: "subagent",
          rootThreadId: ThreadId.make("p"),
        },
      } as unknown as EnvironmentThreadShell),
    ).toBe(true);
    expect(
      isExcludedWorkstreamShell({
        ...baseShell,
        lineage: {
          parentThreadId: ThreadId.make("p"),
          relationshipToParent: "fork",
          rootThreadId: ThreadId.make("p"),
          sideChat: true,
        },
      } as unknown as EnvironmentThreadShell),
    ).toBe(true);
    expect(
      isExcludedWorkstreamShell({
        ...baseShell,
        workflowRun: { id: "wf-1" },
      } as unknown as EnvironmentThreadShell),
    ).toBe(true);

    const before = shellSyncSignature(baseShell);
    const after = shellSyncSignature({
      ...baseShell,
      latestRun: { status: "completed", completedAt: "2026-12-10T10:02:00.000Z" },
    } as unknown as EnvironmentThreadShell);
    expect(after).not.toBe(before);
  });

  it("keeps real workstreamsDataAtom stable across receipt, brief, and composer draft writes", () => {
    const unmount = appAtomRegistry.mount(workstreamsDataAtom);
    const first = appAtomRegistry.get(workstreamsDataAtom);

    updateWorkstreamStore((s) => ({
      sendsByWorkstream: dictionary<readonly WorkstreamSendReceipt[]>(s.sendsByWorkstream, {
        Alpha: [makeReceipt({ sendId: "s1", createdAt: "2026-12-10T10:00:00.000Z" })],
      }),
      goals: dictionary<string | null>(s.goals, { Alpha: "Ship iOS workstreams" }),
    }));
    updateWorkstreamComposerDraft("Alpha", { text: "Draft reply" });

    const second = appAtomRegistry.get(workstreamsDataAtom);
    expect(second).toBe(first);
    unmount();
  });

  it("queues overlapping ordinary and forced sync triggers without dropping mid-sync updates", async () => {
    const calls: boolean[] = [];
    let releaseFirst: (() => void) | null = null;
    const queue = createWorkstreamSyncQueue(async (force) => {
      calls.push(force);
      if (calls.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
    });

    const firstRun = queue.trigger(false);
    // An ordinary trigger arriving during an active sync must queue a second pass.
    await queue.trigger(false);
    expect(calls).toEqual([false]);
    releaseFirst!();
    await firstRun;
    expect(calls).toEqual([false, false]);

    // A forced trigger arriving during an active sync must elevate the queued pass to force=true.
    calls.length = 0;
    const secondRun = queue.trigger(false);
    await queue.trigger(false);
    await queue.trigger(true);
    releaseFirst!();
    await secondRun;
    expect(calls).toEqual([false, true]);
  });

  it("computes the earliest foreground wakeup delay for scheduled brief rechecks and retry backoffs", () => {
    const now = 1_000_000;
    expect(nextWorkstreamWakeupDelayMs(new Map(), new Map(), now)).toBeNull();
    expect(
      nextWorkstreamWakeupDelayMs(
        new Map([
          ["done", { remaining: 0, nextAt: now + 1_000 }],
          ["alpha", { remaining: 3, nextAt: now + 30_000 }],
        ]),
        new Map([["d:env-a", now + 60_000]]),
        now,
      ),
    ).toBe(30_000);
    expect(
      nextWorkstreamWakeupDelayMs(
        new Map([["alpha", { remaining: 2, nextAt: now + 40_000 }]]),
        new Map([["b:env-a", now + 10_000]]),
        now,
      ),
    ).toBe(10_000);
  });

  it("assigns inactive section to quiet workstreams, exposes linkedThreads on multi-PR lanes, and rejects reserved rename targets", () => {
    const now = Date.parse("2026-12-10T12:00:00.000Z");
    const quiet = makeThread({
      threadId: "quiet-1",
      updatedAt: "2026-12-05T10:00:00.000Z",
      tags: ["ws:Quiet"],
    });
    const grouped = groupWorkstreams([quiet], [], now);
    expect(grouped.workstreams[0]?.section).toBe("inactive");

    const multiPrThread = makeThread({
      threadId: "multi-pr",
      tags: ["ws:Multi"],
      pullRequests: [
        {
          host: "github.com",
          repository: "markwai/mTalk",
          number: 101,
          url: "https://github.com/markwai/mTalk/pull/101",
          source: "created",
          linkedAt: "2026-12-10T10:00:00.000Z",
          stack: null,
          snapshot: {
            title: "First PR",
            state: "open",
            headBranch: "feat/one",
            baseBranch: "main",
            isDraft: false,
            updatedAt: "2026-12-10T10:00:00.000Z",
            syncedAt: "2026-12-10T10:00:00.000Z",
          },
        },
        {
          host: "github.com",
          repository: "markwai/mTalk",
          number: 102,
          url: "https://github.com/markwai/mTalk/pull/102",
          source: "created",
          linkedAt: "2026-12-10T10:00:00.000Z",
          stack: null,
          snapshot: {
            title: "Second PR",
            state: "open",
            headBranch: "feat/two",
            baseBranch: "main",
            isDraft: false,
            updatedAt: "2026-12-10T10:00:00.000Z",
            syncedAt: "2026-12-10T10:00:00.000Z",
          },
        },
      ],
    });
    const multiGrouped = groupWorkstreams([multiPrThread], [], now);
    const lanes = multiGrouped.workstreams[0]?.lanes ?? [];
    expect(lanes).toHaveLength(2);
    expect(lanes.some((l) => l.threads.length === 0 && l.linkedThreads.length === 1)).toBe(true);
    expect(lanes.every((l) => (l.threads[0] ?? l.linkedThreads[0]) !== undefined)).toBe(true);

    expect(validWorkstreamName("-")).toBe(false);
    expect(validWorkstreamName("a/b")).toBe(false);
    expect(validWorkstreamName("ungrouped")).toBe(false);
    expect(validWorkstreamName("Valid Name")).toBe(true);
  });

  it("hides ws:instructions setup turns on lead threads", () => {
    const items = [
      { item: { type: "user_message", messageId: "ws:instructions:1", runId: "r0" } },
      { item: { type: "assistant_message", messageId: "a0", runId: "r0" } },
      { item: { type: "user_message", messageId: "u1", runId: "r1" } },
      { item: { type: "assistant_message", messageId: "a1", runId: "r1" } },
    ];
    expect(hideLeadSetup(items).map((x) => x.item.messageId)).toEqual(["u1", "a1"]);
  });
});
