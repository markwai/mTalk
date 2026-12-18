import {
  buildPodBrief,
  computePodGravityLayout,
  podGravityThreadKey,
  predictPodComposerRoute,
} from "@t3tools/client-runtime/mtalk/podGravity";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId, type PodThreadDigest } from "@t3tools/contracts";
import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { useComposerDraftStore, type DraftId } from "../../composerDraftStore";
import { PodGravityWellHome, PodRouteBar } from "./PodGravityWellHome";
import type { PodGravityController } from "./usePodGravityController";

const envA = EnvironmentId.make("env-mbp");
const envB = EnvironmentId.make("env-m2");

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
    group: { id: "pod-beta", name: "Velo Beta Readiness" },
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

function Harness({ draftId }: { readonly draftId: DraftId }) {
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
  const ios = makeShell("ios", {
    environmentId: envB,
    title: "iOS long-press actions",
    createdAt: "2026-12-18T09:10:00.000Z",
  });
  const members = [tf, ios];
  const digestsByKey = new Map<string, PodThreadDigest>([
    [
      podGravityThreadKey(tf),
      {
        environmentId: envA,
        threadId: tf.id,
        title: tf.title,
        messageCount: 3,
        latestMessageId: "m1",
        firstUser: "Configure TestFlight external beta groups",
        lastUser: "Upload build",
        lastAssistant: "Velo v0.0.1 (3) is VALID and ready for submission.",
        lastAssistantAt: "2026-12-18T10:00:00.000Z",
        finished: true,
        scheduled: false,
      },
    ],
    [
      podGravityThreadKey(ios),
      {
        environmentId: envB,
        threadId: ios.id,
        title: ios.title,
        messageCount: 2,
        latestMessageId: "m2",
        firstUser: "Add iOS Home Screen quick actions",
        lastUser: "Check Swift subscriber",
        lastAssistant: "Merged Quick Actions riding the TestFlight build.",
        lastAssistantAt: "2026-12-18T09:50:00.000Z",
        finished: true,
        scheduled: false,
      },
    ],
  ]);

  const [selectedThreadKey, setSelectedThreadKey] = useState<string | null>(null);
  const layout = computePodGravityLayout(members);
  const brief = buildPodBrief({ groupName: "Velo Beta Readiness", layout, digestsByKey });

  const controller: PodGravityController = {
    group: { id: "pod-beta", name: "Velo Beta Readiness" },
    members,
    layout,
    brief,
    digestsByKey,
    envLabelById: new Map([
      [envA, "MBP"],
      [envB, "M2"],
    ]),
    selectedThreadKey,
    viewMode: "well",
    setViewMode: () => {},
    ghostSpokes: new Set(),
    receipt: null,
    dismissReceipt: () => {},
    selectThread: (key) => setSelectedThreadKey(key),
    clearSelection: () => setSelectedThreadKey(null),
    openMember: () => {},
    markMemberRead: () => {},
    startNewThreadInPod: () => {},
    predictForPrompt: (prompt) =>
      predictPodComposerRoute({ text: prompt, selectedThreadKey, members, digestsByKey }),
    shouldInterceptSend: () => true,
    resolveInterceptEnvironmentId: () => envA,
    handleInterceptSend: async () => true,
  };

  return (
    <div className="flex h-[760px] w-[760px] flex-col bg-background">
      <PodGravityWellHome
        controller={controller}
        composerDraftTarget={draftId}
        orchestratorMessageCount={0}
        composerInsetBottom={90}
      />
      <div className="px-4 pb-3">
        <PodRouteBar controller={controller} composerDraftTarget={draftId} />
      </div>
    </div>
  );
}

describe("PodGravityWellHome", () => {
  it("keeps Pod Brief pinned, opens contextual Thread Brief on click, clears on empty canvas, and updates live route chip", async () => {
    const draftId = "pod-gravity-browser-test" as DraftId;
    useComposerDraftStore.getState().setPrompt(draftId, "");

    await using screen = await render(<Harness draftId={draftId} />);

    await expect.element(screen.getByText("Pod Brief")).toBeVisible();
    await expect.element(screen.getByText("⇢ Auto-route")).toBeVisible();

    // Click Near capsule -> opens contextual Thread Brief in-place while Pod Brief stays visible
    const nearHit = screen.container.querySelector<HTMLElement>(`[data-thread-hit="${envA}:tf"]`)!;
    nearHit.click();

    await expect.element(screen.getByText("Pod Brief")).toBeVisible();
    await expect
      .element(screen.getByText("Configure TestFlight external beta groups"))
      .toBeVisible();
    await expect.element(screen.getByText("↳ External TestFlight set… [MBP]")).toBeVisible();

    // Click empty radar stage -> clears selection back to Auto-route
    const stage = screen.container.querySelector<HTMLElement>("[data-pod-gravity-stage='true']")!;
    stage.click();

    await expect.element(screen.getByText("⇢ Auto-route")).toBeVisible();
    expect(screen.container.querySelector("[data-ctx-card='true']")).toBeNull();

    // Click Far pill -> opens contextual Thread Brief below the pill
    const farHit = screen.container.querySelector<HTMLElement>(`[data-thread-hit="${envB}:ios"]`)!;
    farHit.click();

    await expect.element(screen.getByText("Add iOS Home Screen quick actions")).toBeVisible();
    await expect.element(screen.getByText("↳ iOS long-press actions [M2]")).toBeVisible();

    // Clear and verify live auto-route prediction as composer prompt changes
    stage.click();
    useComposerDraftStore.getState().setPrompt(draftId, "Submit TestFlight build");
    await expect.element(screen.getByText("⇢ External TestFlight set… [MBP]")).toBeVisible();

    useComposerDraftStore.getState().setPrompt(draftId, "What's blocking release?");
    await expect.element(screen.getByText("⇢ Pod orchestrator answers")).toBeVisible();

    useComposerDraftStore.getState().setPrompt(draftId, "Write release notes blog post");
    await expect.element(screen.getByText("⇢ + New thread in Pod")).toBeVisible();
  });
});
