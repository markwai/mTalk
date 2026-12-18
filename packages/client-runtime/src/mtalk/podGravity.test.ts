import { EnvironmentId, ProjectId, ThreadId, type PodThreadDigest } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "../state/models.ts";
import {
  buildPodBrief,
  buildPodThreadBrief,
  computePodGravityLayout,
  podGravityThreadKey,
  podGravityTier,
  predictPodComposerRoute,
} from "./podGravity.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");

function makeShell(
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return {
    environmentId: envA,
    id: ThreadId.make(id),
    projectId: ProjectId.make("proj-1"),
    title: `Thread ${id}`,
    modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: "2026-12-18T10:00:00.000Z",
    updatedAt: "2026-12-18T10:05:00.000Z",
    archivedAt: null,
    settledAt: null,
    settledOverride: null,
    unsettledAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    lastVisitedAt: "2026-12-18T10:05:00.000Z",
    pendingUserInputAt: null,
    tags: [],
    group: { id: "pod-1", name: "Velo Beta Readiness" },
    pullRequests: [],
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingBackgroundTasks: [],
    runningSubagentCount: 0,
    latestRun: null,
    runtime: null,
    source: {
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      unresolvedErrorCount: 0,
    },
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

describe("podGravity", () => {
  it("classifies near, mid, and far tiers and preserves stable spokes across state flips", () => {
    const tf = makeShell("tf", {
      title: "External TestFlight setup",
      createdAt: "2026-12-18T09:00:00.000Z",
      lastVisitedAt: "2026-12-18T09:30:00.000Z",
      latestRun: {
        runId: "r1",
        status: "completed",
        requestedAt: "2026-12-18T09:50:00.000Z",
        startedAt: "2026-12-18T09:50:01.000Z",
        completedAt: "2026-12-18T10:00:00.000Z",
        assistantMessageId: null,
      } as unknown as EnvironmentThreadShell["latestRun"],
    });
    const beta = makeShell("beta", {
      environmentId: envB,
      title: "Beta Readiness",
      createdAt: "2026-12-18T09:10:00.000Z",
      hasPendingApprovals: true,
    });
    const working = makeShell("work", {
      title: "First account",
      createdAt: "2026-12-18T09:20:00.000Z",
      runtime: { status: "running" } as EnvironmentThreadShell["runtime"],
    });
    const read = makeShell("read", {
      title: "iOS long-press",
      createdAt: "2026-12-18T09:30:00.000Z",
    });

    expect(podGravityTier(tf)).toBe("near");
    expect(podGravityTier(beta)).toBe("near");
    expect(podGravityTier(working)).toBe("mid");
    expect(podGravityTier(read)).toBe("far");

    const before = computePodGravityLayout([read, beta, tf, working]);
    expect(before.counts).toEqual({ near: 2, mid: 1, far: 1 });
    const betaSpokeBefore = before.nodes.find((n) => n.thread.id === beta.id)?.spokeIndex;

    // Flip beta from approval (near) to running (mid) — spoke index stays identical!
    const betaWorking = makeShell("beta", {
      environmentId: envB,
      title: "Beta Readiness",
      createdAt: "2026-12-18T09:10:00.000Z",
      runtime: { status: "running" } as EnvironmentThreadShell["runtime"],
    });
    const after = computePodGravityLayout([read, betaWorking, tf, working]);
    const betaSpokeAfter = after.nodes.find((n) => n.thread.id === beta.id)?.spokeIndex;
    expect(betaSpokeAfter).toBe(betaSpokeBefore);
    expect(after.counts).toEqual({ near: 1, mid: 2, far: 1 });
  });

  it("auto-routes explicitly pinned threads, matching child threads, cross-Pod synthesis, and new threads", () => {
    const tf = makeShell("tf", {
      title: "External TestFlight setup",
      branch: "feat/testflight",
    });
    const beta = makeShell("beta", {
      environmentId: envB,
      title: "Beta Readiness and Configurability",
    });
    const digests = new Map<string, PodThreadDigest>([
      [
        podGravityThreadKey(tf),
        {
          environmentId: envA,
          threadId: tf.id,
          title: tf.title,
          messageCount: 4,
          latestMessageId: "m1",
          firstUser: "Configure TestFlight external beta groups",
          lastUser: "Upload build",
          lastAssistant: "Velo v0.0.1 (3) is READY_FOR_BETA_SUBMISSION.",
          lastAssistantAt: "2026-12-18T10:00:00.000Z",
          finished: true,
          scheduled: false,
        },
      ],
    ]);

    // Pinned thread always wins
    const pinned = predictPodComposerRoute({
      text: "What's blocking beta?",
      selectedThreadKey: podGravityThreadKey(beta),
      members: [tf, beta],
      digestsByKey: digests,
    });
    expect(pinned).toEqual({ kind: "thread", thread: beta, pinned: true });

    // Empty text in Auto mode
    expect(
      predictPodComposerRoute({
        text: "   ",
        selectedThreadKey: null,
        members: [tf, beta],
        digestsByKey: digests,
      }),
    ).toEqual({ kind: "auto" });

    // Matching child thread
    const matched = predictPodComposerRoute({
      text: "Submit TestFlight build to Apple",
      selectedThreadKey: null,
      members: [tf, beta],
      digestsByKey: digests,
    });
    expect(matched).toEqual({ kind: "thread", thread: tf, pinned: false });

    // Cross-Pod synthesis
    expect(
      predictPodComposerRoute({
        text: "What's blocking external release?",
        selectedThreadKey: null,
        members: [tf, beta],
        digestsByKey: digests,
      }),
    ).toEqual({ kind: "pod" });

    // Unrelated new task spawns a new thread
    expect(
      predictPodComposerRoute({
        text: "Draft an announcement email for invited testers",
        selectedThreadKey: null,
        members: [tf, beta],
        digestsByKey: digests,
      }),
    ).toEqual({ kind: "new" });
  });

  it("builds deterministic Pod Brief and Thread Brief from digests and shell state", () => {
    const beta = makeShell("beta", {
      title: "Beta Readiness",
      hasPendingApprovals: true,
      pendingBackgroundTasks: [
        { itemId: "sub-1", kind: "subagent", description: "CLI rename + icons" } as never,
      ],
    });
    const digests = new Map<string, PodThreadDigest>([
      [
        podGravityThreadKey(beta),
        {
          environmentId: envA,
          threadId: beta.id,
          title: beta.title,
          messageCount: 3,
          latestMessageId: "m2",
          firstUser: "Finish CLI rename and icons",
          lastUser: "Run tests",
          lastAssistant: "agent-history Velo support done (37/37 pass).",
          lastAssistantAt: "2026-12-18T10:04:00.000Z",
          finished: true,
          scheduled: false,
        },
      ],
    ]);

    const layout = computePodGravityLayout([beta]);
    const podBrief = buildPodBrief({
      groupName: "Velo Beta Readiness",
      layout,
      digestsByKey: digests,
    });
    expect(podBrief.nextItems).toHaveLength(1);
    expect(podBrief.nextItems[0]?.summary).toBe("Approval needed");
    expect(podBrief.latestItems[0]?.snippet).toContain("37/37 pass");

    const threadBrief = buildPodThreadBrief({
      thread: beta,
      digest: digests.get(podGravityThreadKey(beta)),
    });
    expect(threadBrief.about).toContain("Finish CLI rename");
    expect(threadBrief.latest).toContain("37/37 pass");
    expect(threadBrief.runningSubagents).toEqual([{ id: "sub-1", label: "CLI rename + icons" }]);
  });
});
