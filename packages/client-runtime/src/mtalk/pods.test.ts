import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "@effect/vitest";

import type { EnvironmentThreadShell } from "../state/models.ts";
import {
  __resetObservedPodDoneTimestampsForTests,
  isPodThreadAttention,
  isPodThreadWorking,
  resolvePodFallbackModel,
  sortPodsActiveThreads,
  summarizePodHeading,
  summarizePodHeadingsBySection,
  type PodSortableThread,
} from "./pods.ts";

const ENV = EnvironmentId.make("env-1");

function makeThread(id: string, overrides: Partial<PodSortableThread> = {}): PodSortableThread {
  return {
    id: ThreadId.make(id),
    environmentId: ENV,
    createdAt: "2026-12-17T10:00:00.000Z",
    updatedAt: "2026-12-17T10:00:00.000Z",
    unsettledAt: null,
    pendingUserInputAt: null,
    group: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: null,
    blockedOnThreadWait: false,
    connectionPhase: undefined,
    remoteWorking: false,
    latestRun: null,
    pendingBackgroundTasks: [],
    lastVisitedAt: "2026-12-17T10:00:00.000Z",
    source: { pendingRuntimeRequest: null, latestRunQuiet: false },
    ...overrides,
  };
}

function completedRun(completedAt: string, status: "completed" | "failed" = "completed") {
  return {
    runId: `run-${completedAt}` as never,
    status,
    requestedAt: completedAt,
    startedAt: completedAt,
    completedAt,
    assistantMessageId: null,
  };
}

function workingRuntime(updatedAt: string, status: "running" | "preparing" = "running") {
  return {
    status,
    activeRunId: "run-active" as never,
    providerInstanceId: "codex" as never,
    providerName: null,
    lastError: null,
    updatedAt,
  };
}

describe("Pods sorting and attention rules", () => {
  beforeEach(() => {
    __resetObservedPodDoneTimestampsForTests();
  });

  it("treats unread completions and needs-you states as attention, and busy runs as working", () => {
    const unreadDone = makeThread("t-unread", {
      latestRun: completedRun("2026-12-17T12:00:00.000Z"),
      lastVisitedAt: "2026-12-17T11:00:00.000Z",
    });
    const readDone = makeThread("t-read", {
      latestRun: completedRun("2026-12-17T12:00:00.000Z"),
      lastVisitedAt: "2026-12-17T12:05:00.000Z",
    });
    const approval = makeThread("t-approval", { hasPendingApprovals: true });
    const input = makeThread("t-input", { hasPendingUserInput: true });
    const working = makeThread("t-working", {
      runtime: workingRuntime("2026-12-17T12:10:00.000Z"),
    });

    expect(isPodThreadAttention(unreadDone)).toBe(true);
    expect(isPodThreadAttention(readDone)).toBe(false);
    expect(isPodThreadAttention(approval)).toBe(true);
    expect(isPodThreadAttention(input)).toBe(true);
    expect(isPodThreadAttention(working)).toBe(false);
    expect(isPodThreadWorking(working)).toBe(true);
    expect(isPodThreadWorking(approval)).toBe(false);
  });

  it("sorts by recent_done without re-ranking unread above newer read pods, and keeps working pods in place", () => {
    const duoRead = makeThread("duo-1", {
      group: { id: "g-duo", name: "Duo" },
      latestRun: completedRun("2026-12-17T12:28:00.000Z"),
      lastVisitedAt: "2026-12-17T12:29:00.000Z",
    });
    // Previously finished at 12:20, now running a follow-up turn.
    const mtalkPrevDone = makeThread("mtalk-1", {
      group: { id: "g-mtalk", name: "Velo" },
      latestRun: completedRun("2026-12-17T12:20:00.000Z"),
      lastVisitedAt: "2026-12-17T12:21:00.000Z",
    });
    sortPodsActiveThreads({ threads: [duoRead, mtalkPrevDone], sortOrder: "recent_done" });

    const mtalkNowWorking = makeThread("mtalk-1", {
      group: { id: "g-mtalk", name: "Velo" },
      runtime: workingRuntime("2026-12-17T12:30:00.000Z"),
      latestRun: null,
      updatedAt: "2026-12-17T12:30:00.000Z",
    });
    const finishUnread = makeThread("fin-1", {
      group: { id: "g-fin", name: "Finish" },
      latestRun: completedRun("2026-12-17T12:10:00.000Z"),
      lastVisitedAt: "2026-12-17T12:00:00.000Z",
    });
    const skillsOldRead = makeThread("skills-1", {
      group: { id: "g-skills", name: "Skills" },
      latestRun: completedRun("2026-12-17T09:00:00.000Z"),
      lastVisitedAt: "2026-12-17T09:05:00.000Z",
    });

    const recentDone = sortPodsActiveThreads({
      threads: [skillsOldRead, finishUnread, mtalkNowWorking, duoRead],
      sortOrder: "recent_done",
    });
    expect(recentDone.map((t) => t.id)).toEqual(["duo-1", "mtalk-1", "fin-1", "skills-1"]);

    const unreadFirst = sortPodsActiveThreads({
      threads: [skillsOldRead, finishUnread, mtalkNowWorking, duoRead],
      sortOrder: "unread_first",
    });
    expect(unreadFirst.map((t) => t.id)).toEqual(["fin-1", "duo-1", "mtalk-1", "skills-1"]);
  });

  it("includes hidden Pod orchestrators in attention count and Pod ranking", () => {
    const oldMember = makeThread("pod-a-m1", {
      group: { id: "g-a", name: "Pod A" },
      latestRun: completedRun("2026-12-17T10:00:00.000Z"),
      lastVisitedAt: "2026-12-17T10:05:00.000Z",
    });
    const otherPod = makeThread("pod-b-m1", {
      group: { id: "g-b", name: "Pod B" },
      latestRun: completedRun("2026-12-17T11:00:00.000Z"),
      lastVisitedAt: "2026-12-17T11:05:00.000Z",
    });
    const freshOrch = makeThread("pod-orch:g-a:abc", {
      group: { id: "g-a", name: "Pod A" },
      latestRun: completedRun("2026-12-17T12:30:00.000Z"),
      lastVisitedAt: "2026-12-17T12:00:00.000Z",
    });

    const sorted = sortPodsActiveThreads({
      threads: [oldMember, otherPod],
      sortOrder: "recent_done",
      orchestratorsByGroupId: new Map([["g-a", freshOrch]]),
    });
    expect(sorted.map((t) => t.id)).toEqual(["pod-a-m1", "pod-b-m1"]);

    expect(summarizePodHeading([oldMember], freshOrch)).toEqual({
      attentionCount: 1,
      allWorking: false,
    });
  });

  it("marks a Pod allWorking only when all members are working and nothing needs attention", () => {
    const w1 = makeThread("w1", { runtime: workingRuntime("2026-12-17T12:00:00.000Z") });
    const w2 = makeThread("w2", {
      runtime: workingRuntime("2026-12-17T12:01:00.000Z", "preparing"),
    });
    const idleOrch = makeThread("pod-orch:g1:1", {
      latestRun: completedRun("2026-12-17T08:00:00.000Z"),
      lastVisitedAt: "2026-12-17T08:05:00.000Z",
    });
    const attentionOrch = makeThread("pod-orch:g1:2", { hasPendingUserInput: true });

    expect(summarizePodHeading([w1, w2], idleOrch)).toEqual({
      attentionCount: 0,
      allWorking: true,
    });
    expect(summarizePodHeading([w1, w2], attentionOrch)).toEqual({
      attentionCount: 1,
      allWorking: false,
    });
  });

  it("includes hidden orchestrator attention on snoozed and settled Pod headings", () => {
    const settledMember = {
      ...makeThread("m-settled", {
        group: { id: "g-settled", name: "Settled Pod" },
        latestRun: completedRun("2026-12-17T08:00:00.000Z"),
        lastVisitedAt: "2026-12-17T08:05:00.000Z",
      }),
      archivedAt: null,
      pinnedAt: null,
      settledOverride: "settled",
      snoozedAt: null,
      snoozedUntil: null,
    } as unknown as EnvironmentThreadShell;

    const snoozedMember = {
      ...makeThread("m-snoozed", {
        group: { id: "g-snoozed", name: "Snoozed Pod" },
        latestRun: completedRun("2026-12-17T08:00:00.000Z"),
        lastVisitedAt: "2026-12-17T08:05:00.000Z",
      }),
      archivedAt: null,
      pinnedAt: null,
      settledOverride: null,
      snoozedAt: "2026-12-17T09:00:00.000Z",
      snoozedUntil: "2026-12-17T18:00:00.000Z",
    } as unknown as EnvironmentThreadShell;

    const orchSettled = {
      ...makeThread("pod-orch:g-settled:1", {
        group: { id: "g-settled", name: "Settled Pod" },
        latestRun: completedRun("2026-12-17T12:00:00.000Z"),
        lastVisitedAt: "2026-12-17T11:00:00.000Z",
      }),
      archivedAt: null,
    } as unknown as EnvironmentThreadShell;

    const orchSnoozed = {
      ...makeThread("pod-orch:g-snoozed:1", {
        group: { id: "g-snoozed", name: "Snoozed Pod" },
        hasPendingApprovals: true,
      }),
      archivedAt: null,
    } as unknown as EnvironmentThreadShell;

    const summaries = summarizePodHeadingsBySection({
      threads: [settledMember, snoozedMember],
      orchestratorsByGroupId: new Map([
        ["g-settled", orchSettled],
        ["g-snoozed", orchSnoozed],
      ]),
      now: "2026-12-17T12:00:00.000Z",
    });

    expect(summaries.get("group:settled:g-settled")).toEqual({
      attentionCount: 1,
      allWorking: false,
    });
    expect(summaries.get("group:snoozed:g-snoozed")).toEqual({
      attentionCount: 1,
      allWorking: false,
    });
  });

  it("validates saved defaultModelSelection against target providers and skips disabled/unauthenticated ones", () => {
    const disabledSaved = {
      instanceId: "codex",
      enabled: false,
      installed: true,
      status: "disabled",
      auth: { status: "authenticated" },
      models: [{ slug: "gpt-6.3-astra", isLegacy: false }],
    } as never;
    const unauthed = {
      instanceId: "cursor",
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "unauthenticated" },
      models: [{ slug: "grok", isLegacy: false }],
    } as never;
    const healthy = {
      instanceId: "claudeAgent",
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      models: [
        { slug: "claude-old", isLegacy: true },
        { slug: "claude-opus-5-5", isLegacy: false, isDefault: true },
      ],
    } as never;

    const picked = resolvePodFallbackModel(
      { defaultModelSelection: { instanceId: "codex", model: "gpt-6.3-astra" } } as never,
      [disabledSaved, unauthed, healthy],
    );
    expect(picked).toEqual({ instanceId: "claudeAgent", model: "claude-opus-5-5" });

    // Healthy saved model is preserved
    const kept = resolvePodFallbackModel(
      { defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" } } as never,
      [disabledSaved, healthy],
    );
    expect(kept).toEqual({ instanceId: "claudeAgent", model: "claude-opus-5-5" });

    // Returns null when no provider on the target machine is usable
    expect(
      resolvePodFallbackModel(
        { defaultModelSelection: { instanceId: "codex", model: "gpt-6.3-astra" } } as never,
        [disabledSaved, unauthed],
        { instanceId: "codex", model: "gpt-6.3-astra" } as never,
      ),
    ).toBeNull();
  });
});
