import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type PodCandidateThread,
  ThreadId,
  type ThreadGroup,
} from "@t3tools/contracts";
import {
  computeRulePodPlacements,
  filterThreadsForPodsView,
  findPodOrchestrator,
  isActivePodOrchestrator,
  podOrchestratorThreadId,
  sanitizePodIcon,
  sanitizePodName,
} from "@t3tools/shared/mtalk/pods";
import { PodDb } from "./PodDb.ts";

const envA = EnvironmentId.make("env-a");

function makeCandidate(
  overrides: Omit<Partial<PodCandidateThread>, "threadId"> & { threadId: string },
): PodCandidateThread {
  return {
    environmentId: envA,
    threadId: ThreadId.make(overrides.threadId),
    title: overrides.title ?? "Task",
    project: overrides.project ?? "mTalk",
    repository: overrides.repository ?? "markwai/mTalk",
    defaultBranch: overrides.defaultBranch ?? "main",
    branch: overrides.branch ?? null,
    worktreePath: overrides.worktreePath ?? null,
    group: overrides.group ?? null,
    excluded: overrides.excluded ?? false,
    scheduled: overrides.scheduled ?? false,
    isOrchestrator: overrides.isOrchestrator ?? false,
    settledAt: overrides.settledAt ?? null,
    updatedAt: overrides.updatedAt ?? "2026-12-16T12:00:00.000Z",
    pullRequests: overrides.pullRequests ?? [],
    messageCount: overrides.messageCount ?? 2,
    finished: overrides.finished ?? true,
  };
}

describe("Pods deterministic rules & helpers", () => {
  const existingGroup: ThreadGroup = {
    id: "pod-1",
    name: "Auth Migration",
    icon: { kind: "lucide", name: "lock", color: "emerald" },
  };

  it("joins an ungrouped thread sharing a non-default branch with an existing Pod", () => {
    const t1 = makeCandidate({ threadId: "t1", branch: "feat/oauth", group: existingGroup });
    const t2 = makeCandidate({ threadId: "t2", branch: "feat/oauth" });
    const tMain = makeCandidate({ threadId: "t3", branch: "main" });

    const placements = computeRulePodPlacements({
      threads: [t1, t2, tMain],
      accounts: ["github.com/alice"],
      optedOutKeys: new Set(),
      nowMs: Date.parse("2026-12-16T12:10:00.000Z"),
    });

    expect(placements).toEqual([
      {
        environmentId: envA,
        threadId: ThreadId.make("t2"),
        group: existingGroup,
        source: "rule",
        rule: "branch",
      },
    ]);
  });

  it("respects opted-out threads and never moves already-grouped threads", () => {
    const otherGroup: ThreadGroup = { id: "pod-2", name: "Other" };
    const t1 = makeCandidate({ threadId: "t1", branch: "feat/oauth", group: existingGroup });
    const tOptOut = makeCandidate({ threadId: "t2", branch: "feat/oauth" });
    const tGrouped = makeCandidate({ threadId: "t3", branch: "feat/oauth", group: otherGroup });

    const placements = computeRulePodPlacements({
      threads: [t1, tOptOut, tGrouped],
      accounts: [],
      optedOutKeys: new Set([`${envA}:t2`]),
      nowMs: Date.parse("2026-12-16T12:10:00.000Z"),
    });

    expect(placements).toEqual([]);
  });

  it("joins an ungrouped thread sharing an owned PR", () => {
    const pr = {
      host: "github.com",
      repository: "markwai/mTalk",
      number: 42,
      url: "https://github.com/markwai/mTalk/pull/42",
      source: "created" as const,
      linkedAt: "2026-12-16T10:00:00.000Z",
      stack: null,
      snapshot: null,
    };
    const t1 = makeCandidate({ threadId: "t1", group: existingGroup, pullRequests: [pr] });
    const t2 = makeCandidate({ threadId: "t2", pullRequests: [pr] });

    const placements = computeRulePodPlacements({
      threads: [t1, t2],
      accounts: [],
      optedOutKeys: new Set(),
      nowMs: Date.parse("2026-12-16T12:10:00.000Z"),
    });

    expect(placements).toHaveLength(1);
    expect(placements[0]?.rule).toBe("pr");
    expect(placements[0]?.group.id).toBe("pod-1");
  });

  it("sanitizes icons, colors, and Pod names safely", () => {
    const icon = sanitizePodIcon("INVALID ICON!!", "not-a-color", new Set(["red", "orange"]));
    expect(icon.kind).toBe("lucide");
    if (icon.kind === "lucide") {
      expect(icon.name).toBe("layers");
      expect(icon.color).toBe("amber");
    }

    const matched = sanitizePodName("  auth migration  ", [existingGroup]);
    expect(matched.existingGroup?.id).toBe("pod-1");

    const cleaned = sanitizePodName("Billing / Retry? #1", [existingGroup]);
    expect(cleaned.existingGroup).toBeNull();
    expect(cleaned.name).toBe("Billing Retry 1");
  });

  it("finds active Pod orchestrators and handles dissolved and memberless Pods safely", () => {
    const active = {
      id: podOrchestratorThreadId("pod-1", "abcd1234"),
      group: existingGroup,
      archivedAt: null,
      deletedAt: null,
      updatedAt: "2026-12-16T12:00:00.000Z",
    };
    const member = {
      id: "t1",
      group: existingGroup,
      archivedAt: null,
      deletedAt: null,
      updatedAt: "2026-12-16T12:00:00.000Z",
    };
    const dissolved = { ...active, group: null };
    expect(isActivePodOrchestrator(active)).toBe(true);
    expect(isActivePodOrchestrator(dissolved)).toBe(false);
    expect(findPodOrchestrator([active], "pod-1")?.id).toBe(active.id);
    expect(findPodOrchestrator([dissolved], "pod-1")).toBeNull();

    // Pods view hides active orchestrator when members exist, keeps it visible if memberless or on Threads tab.
    expect(filterThreadsForPodsView([active, member], true).map((t) => t.id)).toEqual(["t1"]);
    expect(filterThreadsForPodsView([active], true).map((t) => t.id)).toEqual([active.id]);
    expect(filterThreadsForPodsView([active, member], false).map((t) => t.id)).toEqual([
      active.id,
      "t1",
    ]);
  });

  it("persists placement confirmation, opt-outs, none-memory, and leases in PodDb", () => {
    const db = new PodDb(":memory:");
    try {
      db.savePlacement({ key: "env-a:t1", groupId: "pod-1", source: "model", placedAt: 1000 });
      expect(db.getPlacement("env-a:t1")).toMatchObject({ groupId: "pod-1", confirmed: false });
      db.confirmPlacement("env-a:t1");
      expect(db.getPlacement("env-a:t1")?.confirmed).toBe(true);

      db.saveNone({
        key: "env-a:t2",
        messageCount: 3,
        groupSignature: "pod-1:Auth",
        recordedAt: 1500,
      });
      expect(db.allNone().get("env-a:t2")?.messageCount).toBe(3);

      db.setOptOut(["env-a:t1"], true, 2000);
      expect(db.getPlacement("env-a:t1")).toBeNull();
      expect(db.optedOutKeys().has("env-a:t1")).toBe(true);

      expect(db.acquireLease("@pods-organize", "tok-1", 1000, 5000)).toBe(true);
      expect(db.acquireLease("@pods-organize", "tok-2", 2000, 5000)).toBe(false);
      db.releaseLease("@pods-organize", "tok-1");
      expect(db.acquireLease("@pods-organize", "tok-2", 2000, 5000)).toBe(true);
    } finally {
      db.close();
    }
  });
});
