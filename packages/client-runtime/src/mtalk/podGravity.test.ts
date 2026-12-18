import { EnvironmentId, ProjectId, ThreadId, type PodThreadDigest } from "@t3tools/contracts";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "../state/models.ts";
import {
  buildPodBrief,
  buildPodDigestFetchSignature,
  buildPodThreadBrief,
  computePodGravityLayout,
  mergePodDigestCache,
  podGravityTier,
  podMemberKey,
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

  it("auto-routes pinned, matched, 1-digit PR, slash, short ack, cross-Pod, and new threads", () => {
    const tf = makeShell("tf", {
      title: "External TestFlight setup",
      branch: "feat/testflight",
      pullRequests: [
        {
          host: "github.com",
          repository: "markwai/mTalk",
          number: 7,
          url: "https://github.com/markwai/mTalk/pull/7",
          source: "created",
          snapshot: null,
        } as never,
      ],
    });
    const beta = makeShell("beta", {
      environmentId: envB,
      title: "Beta Readiness and Configurability",
    });
    const digests = new Map<string, PodThreadDigest>([
      [
        podMemberKey(tf),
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

    expect(
      predictPodComposerRoute({
        text: "What's blocking beta?",
        selectedThreadKey: podMemberKey(beta),
        members: [tf, beta],
        digestsByKey: digests,
      }),
    ).toEqual({ kind: "thread", thread: beta, pinned: true });

    expect(
      predictPodComposerRoute({
        text: "   ",
        selectedThreadKey: null,
        members: [tf, beta],
        digestsByKey: digests,
      }),
    ).toEqual({ kind: "auto" });

    expect(
      predictPodComposerRoute({
        text: "Check PR #7 before merging",
        selectedThreadKey: null,
        members: [tf, beta],
        digestsByKey: digests,
      }),
    ).toEqual({ kind: "thread", thread: tf, pinned: false });

    expect(
      predictPodComposerRoute({
        text: "/compact",
        selectedThreadKey: null,
        members: [tf, beta],
        digestsByKey: digests,
      }),
    ).toEqual({ kind: "pod" });

    expect(
      predictPodComposerRoute({
        text: "yes",
        selectedThreadKey: null,
        members: [tf, beta],
        digestsByKey: digests,
      }),
    ).toEqual({ kind: "pod" });

    expect(
      predictPodComposerRoute({
        text: "What's blocking external release?",
        selectedThreadKey: null,
        members: [tf, beta],
        digestsByKey: digests,
      }),
    ).toEqual({ kind: "pod" });

    expect(
      predictPodComposerRoute({
        text: "Draft an announcement email for invited testers",
        selectedThreadKey: null,
        members: [tf, beta],
        digestsByKey: digests,
      }),
    ).toEqual({ kind: "new" });
  });

  it("preserves urgent overflow threads in Pod Brief and merges partial digest failures safely", () => {
    const urgentMembers = Array.from({ length: 10 }, (_, idx) =>
      makeShell(`t${idx}`, {
        environmentId: idx % 2 === 0 ? envA : envB,
        title: `Task ${idx}`,
        createdAt: `2026-12-18T09:${String(idx).padStart(2, "0")}:00.000Z`,
        hasPendingApprovals: true,
        pendingBackgroundTasks:
          idx === 0
            ? [{ itemId: "sub-1", kind: "subagent", description: "CLI rename + icons" } as never]
            : [],
      }),
    );

    const layout = computePodGravityLayout(urgentMembers);
    expect(layout.nodes).toHaveLength(8);
    expect(layout.overflowMembers).toHaveLength(2);

    const digest0: PodThreadDigest = {
      environmentId: envA,
      threadId: urgentMembers[0]!.id,
      title: urgentMembers[0]!.title,
      messageCount: 3,
      latestMessageId: "m2",
      firstUser: "Finish CLI rename and icons",
      lastUser: "Run tests",
      lastAssistant: "agent-history Velo support done (37/37 pass).",
      lastAssistantAt: "2026-12-18T10:04:00.000Z",
      finished: true,
      scheduled: false,
    };
    const digest1: PodThreadDigest = {
      ...digest0,
      environmentId: envB,
      threadId: urgentMembers[1]!.id,
      title: urgentMembers[1]!.title,
    };

    // Merging a failed envB batch preserves envB's previous cached digest while updating envA.
    const prevCache = new Map([
      [podMemberKey(urgentMembers[0]!), digest0],
      [podMemberKey(urgentMembers[1]!), digest1],
    ]);
    const activeKeys = new Set(urgentMembers.map(podMemberKey));
    const merged = mergePodDigestCache(
      prevCache,
      [
        { environmentId: envA, ok: true, digests: [{ ...digest0, lastAssistant: "Updated A" }] },
        { environmentId: envB, ok: false, digests: [] },
      ],
      activeKeys,
    );
    expect(merged.get(podMemberKey(urgentMembers[0]!))?.lastAssistant).toBe("Updated A");
    expect(merged.get(podMemberKey(urgentMembers[1]!))?.lastAssistant).toBe(digest1.lastAssistant);

    // Digest signature ignores updatedAt streaming ticks.
    const sig1 = buildPodDigestFetchSignature(urgentMembers.slice(0, 2), [envA, envB]);
    const ticked = [
      { ...urgentMembers[0]!, updatedAt: "2026-12-18T11:00:00.000Z" },
      urgentMembers[1]!,
    ];
    expect(buildPodDigestFetchSignature(ticked, [envA, envB])).toBe(sig1);

    const brief = buildPodBrief({
      groupName: "Velo Beta Readiness",
      layout,
      digestsByKey: prevCache,
      resolve: mSource,
    });
    // All 10 urgent threads (including the 2 overflow ones) stay reachable in What's Next!
    expect(brief.nextItems).toHaveLength(10);

    const threadBrief = buildPodThreadBrief({
      thread: urgentMembers[0]!,
      digest: digest0,
      resolve: mSource,
    });
    expect(threadBrief.about).toContain("Finish CLI rename");
    expect(threadBrief.latest).toContain("37/37 pass");
    expect(threadBrief.runningSubagents).toEqual([{ id: "sub-1", label: "CLI rename + icons" }]);
  });
});
