import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId, type PodArea } from "@t3tools/contracts";

import type { EnvironmentProject, EnvironmentThreadShell } from "../state/models.ts";
import { buildPodAreaViews } from "./podAreas.ts";

const envA = EnvironmentId.make("env-a");

function makeShell(
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return {
    environmentId: envA,
    id: ThreadId.make(id),
    projectId: ProjectId.make("proj-velo"),
    title: `Thread ${id}`,
    createdAt: "2026-12-18T10:00:00.000Z",
    updatedAt: "2026-12-18T10:00:00.000Z",
    archivedAt: null,
    settledAt: null,
    settledOverride: null,
    unsettledAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    lastVisitedAt: "2026-12-18T10:00:00.000Z",
    pendingUserInputAt: null,
    group: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: null,
    blockedOnThreadWait: false,
    latestRun: null,
    pendingBackgroundTasks: [],
    source: { pendingRuntimeRequest: null, latestRunQuiet: false },
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

const projects: EnvironmentProject[] = [
  {
    environmentId: envA,
    id: ProjectId.make("proj-velo"),
    title: "Velo",
    isScratch: false,
  } as unknown as EnvironmentProject,
  {
    environmentId: envA,
    id: ProjectId.make("proj-duo"),
    title: "duo-browser",
    isScratch: false,
  } as unknown as EnvironmentProject,
];

describe("buildPodAreaViews", () => {
  it("groups Pods and strays into AI Areas, rolls up attention counts, and buckets uncovered items via project fallback", () => {
    const podVelo = { id: "g-velo", name: "Velo Beta Readiness" };
    const podNew = { id: "g-duo", name: "Duo Browser" };

    const t1 = makeShell("t1", {
      group: podVelo,
      hasPendingApprovals: true,
      updatedAt: "2026-12-18T12:00:00.000Z",
    });
    const t2 = makeShell("t2", {
      group: null,
      projectId: ProjectId.make("proj-velo"),
      updatedAt: "2026-12-18T11:30:00.000Z",
    });
    const t3 = makeShell("t3", {
      group: podNew,
      projectId: ProjectId.make("proj-duo"),
      updatedAt: "2026-12-18T12:30:00.000Z",
    });

    const areas: PodArea[] = [
      {
        id: "area-velo",
        name: "Velo",
        icon: { kind: "lucide", name: "rocket", color: "orange" },
        groupIds: ["g-velo"],
        threadKeys: ["env-a:t2"],
      },
    ];

    const views = buildPodAreaViews({
      areas,
      threads: [t1, t2, t3],
      orchestratorsByGroupId: new Map(),
      projects,
      sortOrder: "recent_done",
    });

    expect(views.map((v) => v.name)).toEqual(["duo-browser", "Velo"]);
    const velo = views.find((v) => v.id === "area-velo")!;
    expect(velo.totalThreadCount).toBe(2);
    expect(velo.attentionCount).toBe(1);
    expect(velo.pods).toHaveLength(1);
    expect(velo.strayThreads.map((t) => t.id)).toEqual([ThreadId.make("t2")]);
    expect(velo.isFallback).toBe(false);

    const duo = views.find((v) => v.name === "duo-browser")!;
    expect(duo.isFallback).toBe(true);
    expect(duo.pods).toHaveLength(1);

    // Under unread_first, Velo (attentionCount=1) sorts ahead of newer duo-browser (attentionCount=0).
    const unreadFirst = buildPodAreaViews({
      areas,
      threads: [t1, t2, t3],
      orchestratorsByGroupId: new Map(),
      projects,
      sortOrder: "unread_first",
    });
    expect(unreadFirst.map((v) => v.name)).toEqual(["Velo", "duo-browser"]);
  });

  it("merges newly created same-project threads into an existing AI Area instead of duplicating the Area name", () => {
    const existingAreas: PodArea[] = [
      {
        id: "area-velo",
        name: "Velo",
        groupIds: [],
        threadKeys: ["env-a:t1"],
      },
    ];
    const t1 = makeShell("t1", { projectId: ProjectId.make("proj-velo") });
    const tBrandNew = makeShell("t2", { projectId: ProjectId.make("proj-velo") });

    const views = buildPodAreaViews({
      areas: existingAreas,
      threads: [t1, tBrandNew],
      orchestratorsByGroupId: new Map(),
      projects,
      sortOrder: "recent_done",
    });

    expect(views).toHaveLength(1);
    expect(views[0]!.id).toBe("area-velo");
    expect(views[0]!.strayThreads).toHaveLength(2);
  });

  it("keeps memberless and dissolved Pod orchestrators visible in Areas while hiding orchestrators of populated Pods", () => {
    const populatedPod = { id: "g-pop", name: "Populated Pod" };
    const soloOrchPod = { id: "g-solo", name: "Solo Orch Pod" };

    const popMember = makeShell("t-pop", { group: populatedPod });
    const popOrch = makeShell("pod-orch:g-pop:1", { group: populatedPod });
    const soloOrch = makeShell("pod-orch:g-solo:1", { group: soloOrchPod });
    const dissolvedOrch = makeShell("pod-orch:g-old:1", { group: null });

    const views = buildPodAreaViews({
      areas: [],
      threads: [popMember, popOrch, soloOrch, dissolvedOrch],
      orchestratorsByGroupId: new Map([
        [populatedPod.id, popOrch],
        [soloOrchPod.id, soloOrch],
      ]),
      projects,
      sortOrder: "recent_done",
    });

    expect(views).toHaveLength(1);
    const area = views[0]!;
    expect(area.pods.map((p) => p.group.id)).toEqual([populatedPod.id, soloOrchPod.id]);
    expect(area.pods.find((p) => p.group.id === populatedPod.id)!.members.map((t) => t.id)).toEqual(
      [ThreadId.make("t-pop")],
    );
    expect(area.strayThreads.map((t) => t.id)).toEqual([ThreadId.make("pod-orch:g-old:1")]);
  });
});
