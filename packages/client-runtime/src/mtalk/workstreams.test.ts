import { mFallback } from "gt-i18n";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { organizerOptions } from "./workstreamEngine.ts";
import { launchedWorkstream } from "@t3tools/shared/mtalk/workstreamChat";
import { describe, it, expect } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  ThreadTag,
  WorkstreamName,
  ExistingWorkstreamName,
  EnvironmentId,
  ThreadId,
  ProviderInstanceId,
  WorkstreamActivity,
  WorkstreamSnapshot,
  WorkstreamThread,
  type WorkstreamBrief,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { snapshotPrs } from "./workstreamModel.ts";
import {
  readWorkstreamTag,
  workstreamTagChanges,
  validWorkstreamName,
  placementPrepass,
  ruleLinks,
  groupWorkstreams,
  threadStep,
  reviewDraft,
  reviewDraftThread,
  manualCandidates,
  settleableWorkstreamThreads,
  manualSelection,
  threadKey,
  destinationAvailable,
  threadTone,
  prTone,
  laneMove,
  coveredActivity,
  briefTrigger,
  shouldPlace,
  placementDue,
  unattendedPrs,
  reviewPhase,
  reviewStatus,
  sameActivity,
  workingDaysSince,
  isLocalToday,
  goalLinePlan,
  goalMap,
  suggestionPlan,
} from "./workstreams.ts";
const decodeTag = Schema.decodeSync(ThreadTag);
const decodeExistingName = Schema.decodeSync(ExistingWorkstreamName);
const decodeName = Schema.decodeSync(WorkstreamName);
const decodeThread = Schema.decodeSync(WorkstreamThread);
const decodeSnapshot = Schema.decodeSync(WorkstreamSnapshot);
const decodeActivity = Schema.decodeSync(WorkstreamActivity);
const now = Date.parse("2026-12-07T12:00:00Z");
const env = EnvironmentId.make("local");
function thread(id: string, patch: Partial<WorkstreamThread> = {}): WorkstreamThread {
  return decodeThread({
    environmentId: env,
    threadId: ThreadId.make(id),
    title: id,
    project: "App",
    repository: "github.com/acme/app",
    defaultBranch: "main",
    branch: "feature",
    worktreePath: "/worktrees/feature",
    tags: [],
    personal: false,
    excluded: false,
    scheduled: false,
    settledAt: null,
    updatedAt: "2026-12-07T10:00:00Z",
    snoozed: false,
    waiting: false,
    reply: false,
    working: false,
    failed: false,
    plan: false,
    pullRequests: [],
    messageCount: 2,
    latestMessageId: "m2",
    finished: true,
    ...patch,
  });
}
function pr(
  patch: Partial<NonNullable<ThreadPullRequestLink["snapshot"]>> = {},
  link: Partial<ThreadPullRequestLink> = {},
): ThreadPullRequestLink {
  return {
    host: "github.com",
    repository: "acme/app",
    number: 1,
    url: "https://github.com/acme/app/pull/1",
    source: "manual",
    linkedAt: "2026-12-07T10:00:00Z",
    snapshot: {
      state: "open",
      title: "Feature",
      headBranch: "feature",
      baseBranch: "main",
      isDraft: false,
      syncedAt: "2026-12-07T10:00:00Z",
      updatedAt: "2026-12-07T10:00:00Z",
      author: { login: "mark", name: null, avatarUrl: null },
      ...patch,
    },
    stack: null,
    ...link,
  };
}
const accounts = ["github.com/mark"];
describe("workstream tags", () => {
  it("keeps exact case, last tag wins, none persists and every write cleans stale names", () => {
    expect(readWorkstreamTag(["a", "ws:Hiring", "ws:hiring"])).toBe("hiring");
    expect(readWorkstreamTag(["ws:Hiring", "ws:-"])).toBeNull();
    expect(readWorkstreamTag(["other"])).toBeUndefined();
    expect(workstreamTagChanges(["ws:A", "other", "ws:B"], "A")).toEqual([
      { tag: "ws:A", enabled: false },
      { tag: "ws:A", enabled: true },
      { tag: "ws:B", enabled: false },
    ]);
    expect(workstreamTagChanges(["ws:A", "ws:B"], "B")).toEqual([{ tag: "ws:A", enabled: false }]);
    expect(workstreamTagChanges(["ws:A"], null)).toEqual([
      { tag: "ws:-", enabled: true },
      { tag: "ws:A", enabled: false },
    ]);
    expect(workstreamTagChanges(["ws:-"], undefined)).toEqual([{ tag: "ws:-", enabled: false }]);
    for (const value of ["", "-", "a\nb", "x".repeat(61)])
      expect(validWorkstreamName(value)).toBe(false);
    expect(validWorkstreamName("x".repeat(60))).toBe(true);
    // A control character a thread tag refuses is refused here too.
    expect(validWorkstreamName("Pay\u0085ments")).toBe(false);
    expect(() => decodeName("x".repeat(61))).toThrow();
    expect(decodeExistingName(" Feature ")).toBe(" Feature ");
    expect(decodeTag("ws~:" + "x".repeat(60))).toHaveLength(64);
    expect(decodeName("  " + "x".repeat(60) + "  ")).toHaveLength(60);
    expect(validWorkstreamName("  -  ")).toBe(false);
    expect(workstreamTagChanges([], "  Name  ")).toEqual([{ tag: "ws:Name", enabled: true }]);
  });
});
describe("placement rules", () => {
  it("inherits launch transitively before PR and branch, without merging explicit placements or creating automatic groups", () => {
    const root = thread("root", { tags: ["ws:Launch"] });
    const child = thread("child", {
      worktreePath: null,
      launchedBy: { environmentId: env, threadId: root.threadId },
    });
    const grand = thread("grand", {
      worktreePath: null,
      launchedBy: { environmentId: env, threadId: child.threadId },
    });
    const named = thread("named", { tags: ["ws:Other"] });
    const removed = thread("removed", { tags: ["ws:-"] });
    const result = placementPrepass([grand, child, root, named, removed], accounts, now);
    expect(result.every((r) => r.reason === "launch")).toBe(true);
    expect(result.map((r) => [r.thread.threadId, r.name])).toEqual([
      ["child", "Launch"],
      ["grand", "Launch"],
    ]);
    expect(placementPrepass([thread("a"), thread("b")], accounts, now)).toEqual([]);
    expect(groupWorkstreams([thread("a"), thread("b")], accounts, now).ungrouped).toHaveLength(2);
  });
  it("joins only owned loaded PRs and limits broad PR-linking threads", () => {
    const a = thread("a", { pullRequests: [pr()], branch: null, worktreePath: null });
    const b = thread("b", { pullRequests: [pr()], branch: null, worktreePath: null });
    expect(ruleLinks(a, b, accounts)).toBe("pr");
    expect(ruleLinks(a, b, [])).toBeUndefined();
    expect(ruleLinks({ ...a, pullRequests: [pr({}, { source: "created" })] }, b, accounts)).toBe(
      "pr",
    );
    const created = {
      ...a,
      tags: ["ws:Feature"],
      pullRequests: [pr({ author: null }, { source: "created" })],
    };
    const manual = { ...b, pullRequests: [pr({ author: null })] };
    expect(
      placementPrepass([created, manual], [], now).map((p) => [
        p.thread.threadId,
        p.name,
        p.reason,
      ]),
    ).toEqual([["b", "Feature", "pr"]]);
    expect(
      ruleLinks(
        manual,
        { ...created, pullRequests: [pr({}, { source: "created", snapshot: null })] },
        [],
      ),
    ).toBeUndefined();
    const broad = { ...a, pullRequests: [pr(), pr({}, { number: 2 }), pr({}, { number: 3 })] };
    expect(ruleLinks(broad, b, accounts)).toBeUndefined();
    expect(ruleLinks({ ...broad, branch: "feature" }, b, accounts)).toBe("pr");
    expect(
      ruleLinks(
        {
          ...broad,
          pullRequests: [
            ...broad.pullRequests.slice(0, 2),
            pr({}, { number: 3, source: "stack-dismissed" }),
          ],
        },
        b,
        accounts,
      ),
    ).toBe("pr");
    expect(
      ruleLinks({ ...a, pullRequests: [pr({}, { snapshot: null })] }, b, accounts),
    ).toBeUndefined();
  });
  it("excludes main checkouts, default branches, scheduled runs and unseen launch targets", () => {
    const a = thread("a", { tags: ["ws:Feature"] }),
      b = thread("b");
    expect(ruleLinks(a, b, accounts)).toBe("branch");
    expect(ruleLinks({ ...a, defaultBranch: null }, { ...b, defaultBranch: null }, accounts)).toBe(
      "branch",
    );
    for (const branch of ["main", "master", "trunk", "develop"]) {
      expect(
        ruleLinks(
          { ...a, branch, defaultBranch: null },
          { ...b, branch, defaultBranch: null },
          accounts,
        ),
      ).toBeUndefined();
    }
    expect(ruleLinks({ ...a, branch: "main" }, { ...b, branch: "main" }, accounts)).toBeUndefined();
    expect(ruleLinks({ ...a, worktreePath: null }, b, accounts)).toBeUndefined();
    expect(placementPrepass([a, { ...b, scheduled: true }], accounts, now)).toEqual([]);
    expect(
      placementPrepass(
        [
          { ...a, excluded: true },
          { ...b, launchedBy: { environmentId: env, threadId: a.threadId } },
        ],
        accounts,
        now,
      ),
    ).toEqual([]);
    expect(
      placementPrepass(
        [
          {
            ...b,
            worktreePath: null,
            launchedBy: { environmentId: env, threadId: ThreadId.make("missing") },
          },
        ],
        accounts,
        now,
      ),
    ).toEqual([]);
    const departed = { ...a, excluded: true, movedAway: true };
    expect(
      placementPrepass(
        [departed, { ...b, launchedBy: { environmentId: env, threadId: a.threadId } }],
        accounts,
        now,
      )[0]?.name,
    ).toBe("Feature");
  });
  it("backfills only recent settled work and retries model-none after turn 2 or five messages later", () => {
    const t = thread("a");
    expect(shouldPlace({ ...t, finished: false }, undefined, now)).toBe(false);
    expect(shouldPlace({ ...t, settledAt: "2026-11-01T00:00:00Z" }, undefined, now)).toBe(false);
    expect(shouldPlace({ ...t, settledAt: "2026-12-06T00:00:00Z" }, undefined, now)).toBe(true);
    const turnOne = {
      environmentId: env,
      threadId: t.threadId,
      name: null,
      model: "Luna",
      reason: "model" as const,
      messageCount: 2,
    };
    expect(shouldPlace({ ...t, messageCount: 3 }, turnOne, now)).toBe(false);
    expect(shouldPlace({ ...t, messageCount: 4 }, turnOne, now)).toBe(true);
    const later = { ...turnOne, messageCount: 4 };
    expect(shouldPlace({ ...t, messageCount: 8 }, later, now)).toBe(false);
    expect(shouldPlace({ ...t, messageCount: 9 }, later, now)).toBe(true);
    expect(shouldPlace({ ...t, tags: ["ws:-"], messageCount: 9 }, later, now)).toBe(false);
    expect(placementDue(true, now, now - 120000)).toBe(true);
    expect(placementDue(false, now, now - 120000)).toBe(false);
  });
});
it("settles only idle, writable members and leaves pending requests open", () => {
  const idle = thread("idle", { automaticEligible: true, reply: true });
  expect(
    settleableWorkstreamThreads([
      idle,
      thread("question", { automaticEligible: true, waiting: true }),
      thread("running", { automaticEligible: true, working: true }),
      thread("scheduled", { automaticEligible: true, scheduled: true }),
      thread("settled", { automaticEligible: true, settledAt: idle.updatedAt }),
      thread("read-only", { automaticEligible: false }),
      thread("unknown"),
    ]),
  ).toEqual([idle]);
});

it("defaults on and explains plan quota, estimates and unknown charges before choosing a model", () => {
  expect(DEFAULT_CLIENT_SETTINGS.workstreamsEnabled).toBe(true);
  const instanceId = ProviderInstanceId.make("codex");
  const model = (name: string) => ({
    selection: { instanceId, model: name },
    provider: "Codex",
    label: name,
    economical: false,
    reason: null,
    unavailableUntil: null,
  });
  const plan = { ...model("small"), economical: true, reason: "quota" as const };
  const view = organizerOptions(
    {
      accounts: [],
      placements: [],
      mode: "auto",
      state: "paused",
      model: plan.label,
      selection: plan.selection,
      unavailableUntil: null,
      models: [plan, model("unknown"), { ...model("priced"), rates: { input: 2, output: 8 } }],
    },
    mFallback,
  );
  expect(view.selected).toBe("auto");
  expect(view.summary).toContain("Uses plan quota");
  expect(view.summary).toContain("Waiting for quota to reset");
  expect(view.options.find((o) => o.label.startsWith("unknown"))?.label).toContain(
    "may incur charges",
  );
  expect(view.options.find((o) => o.label.startsWith("priced"))?.label).toContain(
    "$2 in / $8 out per million tokens",
  );
  expect(view.options.find((o) => o.id === "manual")?.value).toBe("manual");
});

describe("list and lanes", () => {
  it("blocks partial moves and drafts until unavailable selections return or are removed", () => {
    const local = thread("same", { automaticEligible: true });
    const remote = { ...local, environmentId: EnvironmentId.make("remote") };
    const selected = new Map([local, remote].map((t) => [threadKey(t), t]));
    const resolve = (threads: readonly WorkstreamThread[]) =>
      manualSelection(selected, manualCandidates(threads), () => true);
    const offline = resolve([local, { ...remote, automaticEligible: false }]);
    expect([...offline.unavailable.values()]).toEqual([remote]);
    expect(offline.moving).toEqual([]);
    expect(resolve([]).draft).toBe(false);
    const reconnected = { ...remote, tags: ["ws:Updated"] };
    expect(resolve([local, reconnected]).moving).toEqual([local, reconnected]);
    selected.delete(threadKey(remote));
    expect(resolve([local]).moving).toEqual([local]);
    selected.clear();
    expect(resolve([]).draft).toBe(true);
  });
  it("keeps settled imports selectable without reopening and refuses stale destinations", () => {
    const member = thread("a", { automaticEligible: true });
    const settled = thread("old", { automaticEligible: true, settledAt: "2023-01-01T00:00:00Z" });
    expect(
      manualCandidates([
        member,
        settled,
        thread("child", { excluded: true, automaticEligible: true }),
        thread("locked", { automaticEligible: false }),
      ]),
    ).toEqual([member, settled]);
    const destination = { type: "thread" as const, threadId: member.threadId, environmentId: env };
    expect(destinationAvailable(destination, env, undefined, [member])).toBe(true);
    for (const unavailable of [
      { waiting: true },
      { settledAt: settled.settledAt },
      { snoozed: true },
      { scheduled: true },
    ])
      expect(
        destinationAvailable(destination, env, undefined, [{ ...member, ...unavailable }]),
      ).toBe(false);
    expect(
      destinationAvailable(
        { ...destination, environmentId: EnvironmentId.make("elsewhere") },
        env,
        undefined,
        [member],
      ),
    ).toBe(false);
    const offline = {
      mode: "manual" as const,
      state: "unconfigured" as const,
      model: null,
      selection: null,
      unavailableUntil: null,
      accounts: [],
      placements: [],
    };
    expect(destinationAvailable({ type: "auto" }, env, offline, [member])).toBe(false);
    expect(destinationAvailable({ type: "lead" }, env, offline, [member])).toBe(true);
    const oldServer = {
      state: "ready" as const,
      model: null,
      selection: null,
      unavailableUntil: null,
      accounts: [],
      placements: [],
    };
    expect(destinationAvailable({ type: "auto" }, env, oldServer, [member])).toBe(false);
    expect(destinationAvailable({ type: "lead" }, env, oldServer, [member])).toBe(false);
    expect(destinationAvailable({ type: "new" }, env, oldServer, [member])).toBe(true);
    const legacy = { type: "thread" as const, threadId: member.threadId };
    const imported = { ...member, environmentId: EnvironmentId.make("other") };
    expect(destinationAvailable(legacy, env, oldServer, [member])).toBe(false);
    expect(destinationAvailable(legacy, env, oldServer, [imported, member])).toBe(false);
    expect(destinationAvailable(destination, env, oldServer, [imported, member])).toBe(true);
    const eligible = { ...member, pullRequests: [pr()] };
    expect(
      reviewDraftThread(pr(), [
        { ...eligible, excluded: true },
        { ...eligible, pullRequests: [pr({}, { source: "stack-dismissed" })] },
        eligible,
      ]),
    ).toBe(eligible);
    const draft = reviewDraft(pr(), "Keep my draft");
    expect(draft).toContain("Keep my draft\n\n");
    expect(draft).toContain(pr().url);
    expect(draft).toContain("Do not edit");
    expect(reviewDraft(pr(), draft)).toBe(draft);
    expect(
      reviewDraftThread(pr(), [{ ...eligible, settledAt: settled.settledAt }]),
    ).toBeUndefined();
  });
  it("uses PR evidence for build, review, ready and follow-ups", () => {
    for (const [link, step] of [
      [pr({ isDraft: true }), 2],
      [pr({ reviewDecision: "approved", mergeability: "mergeable", checksState: "pending" }), 3],
      [pr({ reviewDecision: "approved", mergeability: "mergeable", checksState: "passing" }), 4],
      [pr({ state: "merged" }), 5],
    ] as const) {
      const member = thread("build", { tags: ["ws:Feature"], pullRequests: [link] });
      expect(groupWorkstreams([member], accounts, now).workstreams[0]?.lanes[0]?.step).toBe(step);
    }
  });
  it("derives steps, colour precedence, sections and unknown-PR settlement", () => {
    const t = thread("a", { tags: ["ws:Feature"], worktreePath: null, branch: "main" });
    expect(threadStep(t)).toBe(0);
    expect(threadStep({ ...t, stepHint: "dive" })).toBe(0);
    expect(threadStep({ ...t, plan: true, worktreePath: "/work" })).toBe(1);
    expect(threadStep({ ...t, worktreePath: "/work" })).toBe(2);
    expect(threadStep({ ...t, branch: "fix" })).toBe(2);
    expect(threadStep({ ...t, branch: "fix", defaultBranch: "fix" })).toBe(0);
    expect(threadStep({ ...t, stepHint: "full-send" })).toBe(2);
    expect(threadStep({ ...t, stepHint: "architect" })).toBe(1);
    expect(threadStep({ ...t, stepHint: "babysit" })).toBe(0);
    expect(threadStep({ ...t, stepHint: "babysit", branch: "fix" })).toBe(2);
    expect(threadTone({ ...t, waiting: true, failed: true, working: true })).toBe("you");
    expect(threadTone({ ...t, snoozed: true, reply: true })).toBe("idle");
    expect(threadTone({ ...t, interrupted: true })).toBe("blocked");
    expect(prTone(pr({ isDraft: true, checksState: "failing" }), [t])).toBe("idle");
    expect(prTone(pr({ reviewDecision: "changes-requested" }), [{ ...t, waiting: true }])).toBe(
      "you",
    );
    expect(prTone(pr({ reviewDecision: "changes-requested" }), [t])).toBe("blocked");
    expect(prTone(pr({ reviewDecision: "approved", mergeability: "mergeable" }), [t])).toBe("you");
    expect(groupWorkstreams([t], accounts, now).workstreams[0]?.section).toBe("working");
    expect(
      groupWorkstreams([{ ...t, updatedAt: "2026-12-01T00:00:00Z" }], accounts, now).workstreams[0]
        ?.section,
    ).toBe("inactive");
    const settled = { ...t, settledAt: t.updatedAt };
    expect(groupWorkstreams([settled], accounts, now).workstreams[0]?.section).toBe("settled");
    // Agents done, PR open: waiting on reviewers is not abandonment.
    expect(
      groupWorkstreams([{ ...settled, pullRequests: [pr()] }], accounts, now).workstreams[0]
        ?.section,
    ).toBe("review");
    const unknown = groupWorkstreams(
      [{ ...settled, pullRequests: [pr({}, { snapshot: null })] }],
      accounts,
      now,
    ).workstreams[0]!;
    expect(unknown.section).not.toBe("settled");
    expect(unknown.lanes).toHaveLength(1);
    expect(unknown.lanes[0]?.threads).toEqual([
      { ...settled, pullRequests: [pr({}, { snapshot: null })] },
    ]);
    expect(unknown.prs).toHaveLength(1);
    expect(unknown.lanes[0]?.pr).toMatchObject({
      number: 1,
      url: "https://github.com/acme/app/pull/1",
      snapshot: null,
    });
    expect([unknown.lanes[0]?.move, unknown.lanes[0]?.nextStep.kind]).toEqual(["done", "done"]);
    const unloaded = pr(
      {},
      { number: 2, url: "https://github.com/acme/app/pull/2", snapshot: null },
    );
    const third = pr({}, { number: 3, url: "https://github.com/acme/app/pull/3", snapshot: null });
    const cases: readonly [
      string,
      readonly WorkstreamThread[],
      readonly [number, readonly string[], string][],
    ][] = [
      [
        "loaded and unloaded",
        [{ ...t, pullRequests: [pr(), unloaded] }],
        [
          [1, ["a"], "reviewers"],
          [2, [], "parked"],
        ],
      ],
      [
        "two unloaded",
        [{ ...t, pullRequests: [unloaded, third] }],
        [
          [2, ["a"], "parked"],
          [3, [], "parked"],
        ],
      ],
      [
        "shared unloaded",
        [
          { ...t, pullRequests: [unloaded] },
          { ...t, threadId: ThreadId.make("b"), pullRequests: [unloaded] },
        ],
        [[2, ["a", "b"], "parked"]],
      ],
      [
        "settled unloaded",
        [{ ...settled, pullRequests: [unloaded, third] }],
        [
          [2, ["a"], "done"],
          [3, [], "done"],
        ],
      ],
      [
        "unloaded before terminal",
        [{ ...t, pullRequests: [pr({ state: "merged" }), unloaded] }],
        [
          [1, [], "done"],
          [2, ["a"], "parked"],
        ],
      ],
    ];
    for (const [name, threads, expected] of cases) {
      const lanes = groupWorkstreams(threads, accounts, now).workstreams[0]!.lanes;
      expect(
        lanes
          .map((l) => [l.pr?.number, l.threads.map((t) => t.threadId), l.move])
          .toSorted((a, b) => Number(a[0]) - Number(b[0])),
        name,
      ).toEqual(expected);
      expect(
        lanes
          .flatMap((l) => l.threads)
          .map((t) => t.threadId)
          .toSorted(),
        name,
      ).toEqual(threads.map((t) => t.threadId).toSorted());
      expect(lanes.find((l) => l.pr?.number === 2)?.pr, name).toMatchObject({
        url: unloaded.url,
        snapshot: null,
      });
    }
  });
  it("keeps needs-you global but excludes personal, hidden, nested, scheduled and snoozed rows", () => {
    const t = thread("a", { waiting: true });
    const list = groupWorkstreams(
      [
        t,
        { ...t, threadId: ThreadId.make("personal"), personal: true },
        { ...t, excluded: true },
        { ...t, scheduled: true },
        { ...t, snoozed: true },
        { ...t, settledAt: t.updatedAt },
      ],
      accounts,
      now,
    );
    expect(list.needsYou).toEqual([t]);
    expect(
      groupWorkstreams(
        [
          { ...t, tags: ["ws:Hiring"] },
          { ...t, threadId: ThreadId.make("other"), tags: ["ws:hiring"] },
        ],
        accounts,
        now,
      ).workstreams,
    ).toHaveLength(2);
    expect(
      unattendedPrs([{ ...t, pullRequests: [pr({ checksState: "failing" })] }], accounts),
    ).toHaveLength(1);
  });
});
it("attaches scheduled automation to an owned PR without creating membership", () => {
  const parent = thread("parent", { tags: ["ws:Feature"], pullRequests: [pr()] });
  const automation = thread("automation", { scheduled: true, working: true, pullRequests: [pr()] });
  const result = groupWorkstreams([parent, automation], accounts, now);
  expect(result.workstreams[0]?.threads).toEqual([parent]);
  expect(result.workstreams[0]?.automation).toEqual([automation]);
  expect(result.workstreams[0]?.lanes[0]?.tone).toBe("review");
  expect(result.ungrouped).toEqual([]);
});
describe("brief trigger rules", () => {
  const t = thread("a", { tags: ["ws:Feature"] });
  const activity = coveredActivity([t], []);
  const brief: WorkstreamBrief = {
    name: "Feature",
    goal: "Goal",
    where: "Here",
    nextStep: "Next",
    replies: [],
    model: "Luna",
    writtenAt: now - 3600_000,
    activity,
  };
  const base = {
    enabled: true,
    name: "Feature",
    settled: false,
    brief,
    activity,
    now,
    changedAt: now - 120000,
  };
  it("fires at a quiet turning point, five messages, three changed hours, explicit Refresh or first open", () => {
    const joined = coveredActivity([t, thread("b")], []);
    expect(briefTrigger({ ...base, activity: joined })).toBe(true);
    expect(briefTrigger({ ...base, activity: joined, changedAt: now - 119999 })).toBe(false);
    expect(
      briefTrigger({ ...base, activity: coveredActivity([{ ...t, waiting: true }], []) }),
    ).toBe(true);
    expect(
      briefTrigger({ ...base, activity: coveredActivity([t], [pr({ state: "merged" })]) }),
    ).toBe(true);
    const reviewed = {
      ...brief,
      activity: coveredActivity(
        [t],
        [pr({ reviewDecision: "review-required", checksState: "passing" })],
      ),
    };
    expect(
      briefTrigger({
        ...base,
        brief: reviewed,
        activity: coveredActivity(
          [t],
          [pr({ reviewDecision: "changes-requested", checksState: "passing" })],
        ),
      }),
    ).toBe(true);
    expect(
      briefTrigger({
        ...base,
        brief: reviewed,
        activity: coveredActivity(
          [t],
          [pr({ reviewDecision: "review-required", checksState: "failing" })],
        ),
      }),
    ).toBe(true);
    expect(
      briefTrigger({
        ...base,
        brief: reviewed,
        activity: coveredActivity(
          [t],
          [pr({ reviewDecision: "review-required", checksState: "pending" })],
        ),
      }),
    ).toBe(false);
    expect(
      briefTrigger({
        ...base,
        activity: coveredActivity([{ ...t, messageCount: 7 }], []),
        changedAt: now,
      }),
    ).toBe(true);
    expect(
      briefTrigger({
        ...base,
        brief: { ...brief, writtenAt: now - 10800_000 },
        activity: coveredActivity([{ ...t, latestMessageId: "m3" }], []),
      }),
    ).toBe(true);
    expect(briefTrigger({ ...base, refresh: true })).toBe(true);
    expect(briefTrigger({ ...base, brief: null, opened: true })).toBe(true);
  });
  it("refuses unchanged activity, the ten-minute floor, Settled, Ungrouped, off and missing brief without opening", () => {
    expect(briefTrigger(base)).toBe(false);
    const changed = coveredActivity([{ ...t, messageCount: 8 }], []);
    expect(
      briefTrigger({ ...base, activity: changed, brief: { ...brief, writtenAt: now - 599999 } }),
    ).toBe(false);
    for (const patch of [{ enabled: false }, { name: null }, { settled: true }])
      expect(briefTrigger({ ...base, ...patch, refresh: true })).toBe(false);
    expect(briefTrigger({ ...base, brief: null })).toBe(false);
    expect(briefTrigger({ ...base, brief: null, now: now + 10800_000 })).toBe(false);
    expect(
      briefTrigger({
        ...base,
        activity: changed,
        brief: { ...brief, writtenAt: now - 1 },
        refresh: true,
      }),
    ).toBe(true);
  });
});

it("owner tags always beat later organizer tags and all owner actions clear automatic tags", () => {
  expect(readWorkstreamTag(["ws:Owner", "ws~:Later"])).toBe("Owner");
  expect(readWorkstreamTag(["ws:-", "ws~:Later"])).toBeNull();
  expect(readWorkstreamTag(["ws~:First", "ws~:Last"])).toBe("Last");
  for (const target of ["Moved", "Renamed", null, undefined]) {
    let tags = ["ws~:Auto", "ws:Old", "unrelated"];
    for (const c of workstreamTagChanges(tags, target))
      tags = c.enabled ? [...tags, c.tag] : tags.filter((t) => t !== c.tag);
    expect(tags.some((t) => t.startsWith("ws~:"))).toBe(false);
    expect(readWorkstreamTag(tags)).toBe(target);
  }
  expect(workstreamTagChanges(["ws:Owner", "ws~:Old"], "New", true)).not.toContainEqual({
    tag: "ws:Owner",
    enabled: false,
  });
});
it("closed PRs ignore old failure and moving signals and duplicate links keep terminal, loaded, newest snapshots", () => {
  const t = thread("t", { tags: ["ws:Feature"], failed: true, working: true });
  for (const state of ["closed", "merged"] as const) {
    expect(
      prTone(pr({ state, checksState: "failing", reviewDecision: "changes-requested" }), [t]),
    ).toBe("idle");
    expect(
      prTone(
        pr(
          { state, checksState: "pending" },
          {
            watch: {
              startedAt: t.updatedAt,
              headSha: null,
              failedChecks: [],
              passed: false,
              passedChecks: [],
              remarksThrough: t.updatedAt,
              remarkIds: [],
              conflicting: false,
              wakes: 0,
            },
          },
        ),
        [t],
      ),
    ).toBe("idle");
  }
  const merged = pr({ state: "merged", updatedAt: "2026-12-06T00:00:00Z" });
  for (const links of [
    [merged, pr(), pr({}, { snapshot: null })],
    [pr({}, { snapshot: null }), pr(), merged],
  ]) {
    const grouped = groupWorkstreams(
      links.map((p, i) => thread(String(i), { tags: ["ws:Feature"], pullRequests: [p] })),
      accounts,
      now,
    );
    expect(grouped.workstreams[0]?.prs).toHaveLength(1);
    expect(grouped.workstreams[0]?.prs[0]?.snapshot?.state).toBe("merged");
  }
  expect(
    unattendedPrs(
      [
        thread("open", { pullRequests: [pr({ checksState: "failing" })] }),
        thread("merged", { pullRequests: [merged] }),
      ],
      accounts,
    ),
  ).toEqual([]);
  const newer = pr({ title: "New", updatedAt: "2026-12-07T11:00:00Z" });
  expect(
    groupWorkstreams(
      [
        thread("a", { tags: ["ws:F"], pullRequests: [newer] }),
        thread("b", { tags: ["ws:F"], pullRequests: [pr()] }),
      ],
      accounts,
      now,
    ).workstreams[0]?.prs[0]?.snapshot?.title,
  ).toBe("New");
});
it("groups reserved JavaScript keys safely", () => {
  expect(
    groupWorkstreams(
      [thread("a", { tags: ["ws:__proto__"] }), thread("b", { tags: ["ws:constructor"] })],
      accounts,
      now,
    )
      .workstreams.map((w) => w.name)
      .sort(),
  ).toEqual(["__proto__", "constructor"]);
});
it("reasks none once for new names, excluding offline and read-only threads", () => {
  const t = thread("a");
  const previous = {
    environmentId: env,
    threadId: t.threadId,
    name: null,
    model: "Luna",
    reason: "model" as const,
    messageCount: 2,
    nameSet: '["A"]',
  };
  expect(shouldPlace(t, previous, now, '["A","B"]')).toBe(true);
  expect(shouldPlace(t, { ...previous, nameSet: '["A","B"]' }, now, '["A","B"]')).toBe(false);
  expect(shouldPlace(t, previous, now, "[]")).toBe(false);
  expect(shouldPlace({ ...t, automaticEligible: false }, undefined, now)).toBe(false);
  for (const n of ["ungrouped", "Ungrouped", "/", ".", "..", "x?y", "x#y"])
    expect(validWorkstreamName(n)).toBe(false);
});

it("revisits launch inheritance when a parent becomes placed by PR", () => {
  const anchor = thread("anchor", { tags: ["ws:PR"], worktreePath: null, pullRequests: [pr()] });
  const parent = thread("parent", { worktreePath: null, pullRequests: [pr()] });
  const child = thread("child", { launchedBy: { environmentId: env, threadId: parent.threadId } });
  const branch = thread("branch", { tags: ["ws:Branch"] });
  const result = placementPrepass([child, parent, branch, anchor], accounts, now);
  expect(result.find((r) => r.thread.threadId === child.threadId)?.name).toBe("PR");
  expect(result.find((r) => r.thread.threadId === child.threadId)?.reason).toBe("launch");
});

it("propagates a source's upgraded name to PR-dependent placements", () => {
  const branchAnchor = thread("a", { tags: ["ws:A"] });
  const prAnchor = thread("b", { tags: ["ws:B"], worktreePath: null, pullRequests: [pr()] });
  const root = thread("root");
  const parent = thread("parent", {
    worktreePath: null,
    launchedBy: { environmentId: env, threadId: root.threadId },
    pullRequests: [pr(), pr({}, { number: 2 })],
  });
  const dependent = thread("dependent", {
    worktreePath: null,
    pullRequests: [pr({}, { number: 2 })],
  });
  const result = placementPrepass([parent, dependent, root, prAnchor, branchAnchor], accounts, now);
  expect(result.find((p) => p.thread.threadId === parent.threadId)?.name).toBe("A");
  expect(result.find((p) => p.thread.threadId === dependent.threadId)?.name).toBe("A");
  expect(result.find((p) => p.thread.threadId === dependent.threadId)?.reason).toBe("pr");
});

it("uses a reopened snapshot in either order and retains duplicate ownership evidence", () => {
  const closed = pr({ state: "closed", updatedAt: "2026-12-06T00:00:00Z" });
  const reopened = pr({
    state: "open",
    checksState: "failing",
    updatedAt: "2026-12-07T11:00:00Z",
    author: null,
  });
  for (const evidence of [pr({}, { source: "created" }), pr()]) {
    for (const links of [
      [closed, evidence, reopened],
      [reopened, evidence, closed],
    ]) {
      const threads = links.map((p, i) =>
        thread(String(i), { tags: ["ws:Feature"], pullRequests: [p] }),
      );
      const ownerAccounts = evidence.source === "created" ? [] : accounts;
      const grouped = groupWorkstreams(threads, ownerAccounts, now).workstreams[0]!;
      expect(grouped.prs).toHaveLength(1);
      expect(grouped.lanes).toHaveLength(1);
      expect(grouped.prs[0]?.snapshot?.state).toBe("open");
      expect(grouped.prs[0]?.snapshot?.checksState).toBe("failing");
      expect(grouped.prs[0]?.snapshot?.author?.login).toBe("mark");
      expect(unattendedPrs(threads, ownerAccounts)).toHaveLength(1);
      if (evidence.source === "created") expect(grouped.prs[0]?.source).toBe("created");
    }
  }
});

it("keeps lead chats out of every member list and retains their empty workstream", () => {
  const lead = thread("lead", {
    tags: ["ws-lead:Goal", "ws:Wrong"],
    messageCount: 2,
    excluded: true,
    waiting: true,
  });
  const groups = groupWorkstreams([lead], [], now);
  expect(groups.ungrouped).toEqual([]);
  expect(groups.needsYou).toEqual([]);
  expect(groups.workstreams).toHaveLength(1);
  expect(groups.workstreams[0]).toMatchObject({
    name: "Goal",
    threads: [],
    lead,
    section: "inactive",
  });
  expect(
    groupWorkstreams([{ ...lead, tags: [...lead.tags, "ws-lead-archived"] }], [], now).workstreams,
  ).toEqual([]);
});
it("inherits a lead's durable tag across machines without waiting for a completed run", () => {
  const lead = thread("lead", { tags: ["ws-lead:Goal"], excluded: true });
  const child = thread("new", {
    launchedBy: { environmentId: lead.environmentId, threadId: lead.threadId },
    finished: false,
  });
  expect(launchedWorkstream(child, [lead, child])).toBe("Goal");
  expect(launchedWorkstream({ ...child, tags: ["ws:Manual"] }, [lead, child])).toBeUndefined();
  expect(
    launchedWorkstream(
      {
        ...child,
        launchedBy: { ...child.launchedBy!, environmentId: EnvironmentId.make("other") },
      },
      [lead, child],
    ),
  ).toBeUndefined();
});

describe("reviewPhase", () => {
  const people = ["alice", "bob", "carol", "dave", "erin"];
  const review = (
    patch: Partial<NonNullable<NonNullable<ThreadPullRequestLink["snapshot"]>["review"]>> = {},
  ): NonNullable<NonNullable<ThreadPullRequestLink["snapshot"]>["review"]> => ({
    hostDecision: "review-required",
    mergeState: "blocked",
    requested: people.map((login) => ({ login, kind: "user" as const })),
    requestedCount: people.length,
    verdicts: [],
    commented: [],
    otherReviewerCount: 4,
    waitingSince: "2026-12-07T09:00:00Z",
    requiredChecksState: "passing",
    autoMergeEnabled: false,
    inMergeQueue: false,
    ...patch,
  });
  const humanApproval = [{ login: "alice", state: "approved" as const, onHead: true }];
  const idle = thread("a", { settledAt: "2026-12-07T10:00:00Z" });
  const phase = (r: ReturnType<typeof review>, snap = {}, threads = [idle]) =>
    reviewPhase(pr({ review: r, ...snap }), threads);

  it("groups every lane by whose move while preserving sidebar urgency", () => {
    const cases: readonly [
      string,
      Partial<WorkstreamThread>,
      ThreadPullRequestLink | null,
      string,
      string,
    ][] = [
      ["question", { waiting: true, working: true }, null, "you", "answer"],
      ["reply", { reply: true }, null, "you", "reply"],
      ["failed", { failed: true }, null, "you", "restart"],
      ["stopped", { interrupted: true }, null, "you", "restart"],
      ["working", { working: true }, null, "agents", "working"],
      ["idle", {}, null, "parked", "idle"],
      ["snoozed", { snoozed: true, reply: true }, null, "parked", "snoozed"],
      ["settled", { settledAt: idle.updatedAt }, null, "done", "done"],
      [
        "ready",
        {},
        pr({
          review: review({
            hostDecision: "approved",
            mergeState: "clean",
            verdicts: humanApproval,
          }),
        }),
        "you",
        "ready",
      ],
      [
        "no reviewers",
        {},
        pr({ review: review({ requested: [], requestedCount: 0 }) }),
        "you",
        "no-reviewers",
      ],
      ["blocker unattended", {}, pr({ checksState: "failing" }), "you", "follow-up"],
      ["blocker working", { working: true }, pr({ checksState: "failing" }), "agents", "working"],
      ["queued", {}, pr({ review: review({ autoMergeEnabled: true }) }), "agents", "queued"],
      ["review", {}, pr({ review: review() }), "reviewers", "waiting"],
      [
        "checks with agent",
        { working: true },
        pr({ checksState: "pending", review: review({ requiredChecksState: "pending" }) }),
        "agents",
        "working",
      ],
      [
        "stacked",
        {},
        pr(
          { review: review() },
          {
            number: 2,
            stack: {
              kind: "native",
              id: "s",
              number: 9,
              url: "https://github.com/acme/app/stack/9",
              base: "main",
              layers: [
                { number: 1, headBranch: "a", state: "open" },
                { number: 2, headBranch: "b", state: "open" },
              ],
            },
          },
        ),
        "reviewers",
        "stacked",
      ],
      ["draft", {}, pr({ isDraft: true }), "parked", "draft"],
      ["draft checks", {}, pr({ isDraft: true, checksState: "failing" }), "parked", "draft"],
      ["merged unsettled", {}, pr({ state: "merged" }), "you", "settle"],
      ["closed unsettled", {}, pr({ state: "closed" }), "you", "settle"],
      ["merged settled", { settledAt: idle.updatedAt }, pr({ state: "merged" }), "done", "done"],
    ];
    for (const [name, flags, link, move, kind] of cases) {
      const t = thread(name, { ...flags, tags: ["ws:Feature"], pullRequests: link ? [link] : [] });
      const lane = groupWorkstreams([t], accounts, now).workstreams[0]!.lanes[0]!;
      expect([lane.move, lane.nextStep.kind], name).toEqual([move, kind]);
      expect(laneMove(lane), name).toBe(move);
    }
    const waiting = pr({ review: review() });
    const ready = pr(
      {
        review: review({ hostDecision: "approved", mergeState: "clean", verdicts: humanApproval }),
      },
      { number: 2 },
    );
    const mixed = groupWorkstreams(
      [
        thread("review", { tags: ["ws:Mixed"], pullRequests: [waiting] }),
        thread("ready", { tags: ["ws:Mixed"], pullRequests: [ready] }),
        thread("idle", { tags: ["ws:ReviewIdle"] }),
        thread("review idle", { tags: ["ws:ReviewIdle"], pullRequests: [waiting] }),
        thread("settled", { tags: ["ws:ReviewIdle"], settledAt: idle.updatedAt }),
      ],
      accounts,
      now,
    ).workstreams;
    expect(mixed.find((w) => w.name === "Mixed")).toMatchObject({
      section: "working",
      inReview: [expect.anything()],
    });
    expect(mixed.find((w) => w.name === "ReviewIdle")).toMatchObject({
      section: "review",
      tone: "review",
    });
    const many = groupWorkstreams(
      [
        thread("both", { tags: ["ws:Many"], pullRequests: [waiting, ready] }),
        thread("unknown", {
          tags: ["ws:Many"],
          pullRequests: [pr({}, { snapshot: null, number: 3 })],
        }),
        thread("done", { tags: ["ws:Many"], settledAt: idle.updatedAt }),
      ],
      accounts,
      now,
    ).workstreams[0]!;
    expect(many.lanes.flatMap((l) => l.threads.map((t) => t.threadId)).toSorted()).toEqual([
      "both",
      "done",
      "unknown",
    ]);
    const watched = pr(
      { checksState: "failing" },
      {
        watch: {
          startedAt: idle.updatedAt,
          headSha: null,
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: idle.updatedAt,
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        },
      },
    );
    const member = (id: string, patch: Partial<WorkstreamThread> = {}) =>
      thread(id, { tags: ["ws:Feature"], ...patch });
    const merged = pr({ state: "merged" });
    const open = pr({ review: review() }, { number: 2 });
    const regressions: readonly [
      string,
      readonly WorkstreamThread[],
      readonly [number | null, string, string][],
      string,
      string?,
    ][] = [
      [
        "scheduled reply",
        [
          member("review", { pullRequests: [waiting] }),
          thread("scheduled", { scheduled: true, reply: true, pullRequests: [waiting] }),
        ],
        [[1, "reviewers", "waiting"]],
        "review",
      ],
      [
        "settled with automation",
        [
          member("settled", { settledAt: idle.updatedAt, pullRequests: [merged] }),
          thread("scheduled", { scheduled: true, working: true, pullRequests: [merged] }),
        ],
        [[1, "done", "done"]],
        "settled",
      ],
      [
        "watched blocker",
        [member("watching", { pullRequests: [watched] })],
        [[1, "agents", "working"]],
        "working",
      ],
      [
        "settled stopped",
        [
          member("settled", {
            settledAt: idle.updatedAt,
            interrupted: true,
            reply: true,
            failed: true,
            working: true,
            waiting: true,
            pullRequests: [waiting],
          }),
        ],
        [[1, "reviewers", "waiting"]],
        "review",
      ],
      [
        "two PRs",
        [member("both", { pullRequests: [merged, open] })],
        [
          [1, "done", "done"],
          [2, "reviewers", "waiting"],
        ],
        "review",
      ],
      [
        "merged snoozed",
        [member("snoozed", { snoozed: true, pullRequests: [merged] })],
        [[1, "parked", "snoozed"]],
        "working",
      ],
      [
        "merged working",
        [member("working", { working: true, pullRequests: [merged] })],
        [[1, "agents", "working"]],
        "working",
      ],
      [
        "merged waiting",
        [member("waiting", { waiting: true, pullRequests: [merged] })],
        [[1, "you", "answer"]],
        "working",
      ],
      [
        "closed reply",
        [member("reply", { reply: true, pullRequests: [pr({ state: "closed" })] })],
        [[1, "you", "reply"]],
        "working",
      ],
      [
        "merged failed",
        [member("failed", { failed: true, pullRequests: [merged] })],
        [[1, "you", "restart"]],
        "working",
      ],
      [
        "merged interrupted",
        [member("stopped", { interrupted: true, pullRequests: [merged] })],
        [[1, "you", "restart"]],
        "working",
      ],
      [
        "stack reply",
        [member("reply", { reply: true, pullRequests: [waiting, open] })],
        [
          [1, "you", "reply"],
          [2, "reviewers", "waiting"],
        ],
        "working",
      ],
      [
        "stack ready",
        [
          member("reply", {
            reply: true,
            pullRequests: [
              waiting,
              pr(
                {
                  review: review({
                    hostDecision: "approved",
                    mergeState: "clean",
                    verdicts: humanApproval,
                  }),
                },
                { number: 2 },
              ),
            ],
          }),
        ],
        [
          [1, "you", "reply"],
          [2, "you", "ready"],
        ],
        "working",
      ],
      [
        "unloaded external waiting",
        [
          member("settled", {
            settledAt: idle.updatedAt,
            pullRequests: [pr({}, { snapshot: null, number: 4 })],
          }),
          thread("outside", {
            waiting: true,
            pullRequests: [pr({}, { snapshot: null, number: 4 })],
          }),
        ],
        [[4, "you", "answer"]],
        "working",
      ],
      [
        "unloaded external working",
        [
          member("settled", {
            settledAt: idle.updatedAt,
            pullRequests: [pr({}, { snapshot: null, number: 4 })],
          }),
          thread("outside", {
            working: true,
            pullRequests: [pr({}, { snapshot: null, number: 4 })],
          }),
        ],
        [[4, "agents", "working"]],
        "working",
      ],
      [
        "merged external idle",
        [
          member("settled", { settledAt: idle.updatedAt, pullRequests: [merged] }),
          thread("outside", { pullRequests: [merged] }),
        ],
        [[1, "done", "done"]],
        "settled",
      ],
      [
        "merged external waiting",
        [
          member("settled", { settledAt: idle.updatedAt, pullRequests: [merged] }),
          thread("outside", { waiting: true, pullRequests: [merged] }),
        ],
        [[1, "you", "answer"]],
        "settled",
      ],
      [
        "review interrupted",
        [member("stopped", { interrupted: true, pullRequests: [waiting] })],
        [[1, "you", "restart"]],
        "working",
        "blocked",
      ],
      [
        "review and draft checks",
        [
          member("review", { pullRequests: [waiting] }),
          member("draft", {
            pullRequests: [pr({ isDraft: true, checksState: "failing" }, { number: 2 })],
          }),
        ],
        [
          [1, "reviewers", "waiting"],
          [2, "parked", "draft"],
        ],
        "review",
      ],
    ];
    for (const [name, threads, expected, section, tone] of regressions) {
      const workstream = groupWorkstreams(threads, accounts, now).workstreams[0]!;
      expect(workstream.section, name).toBe(section);
      if (tone) expect(workstream.tone, name).toBe(tone);
      expect(
        workstream.inReview.map((l) => l.pr?.number),
        name,
      ).toEqual(expected.filter(([, move]) => move === "reviewers").map(([number]) => number));
      for (const [number, move, kind] of expected) {
        const lane = workstream.lanes.find((l) => (l.pr?.number ?? null) === number)!;
        expect([lane.move, lane.nextStep.kind], name).toEqual([move, kind]);
        expect(laneMove(lane), name).toBe(move);
      }
    }
    const stackWatch = groupWorkstreams(
      [
        member("watch", {
          pullRequests: [waiting, pr({ review: review() }, { number: 2, watch: watched.watch })],
        }),
      ],
      accounts,
      now,
    ).workstreams[0]!;
    expect(stackWatch.lanes.find((l) => l.pr?.number === 2)?.phase).toMatchObject({
      kind: "waiting",
      watched: true,
    });
    const stackWatchReply = groupWorkstreams(
      [
        member("watch", {
          reply: true,
          pullRequests: [waiting, pr({ review: review() }, { number: 2, watch: watched.watch })],
        }),
      ],
      accounts,
      now,
    ).workstreams[0]!;
    expect(stackWatchReply.lanes.find((l) => l.pr?.number === 2)?.phase).toMatchObject({
      kind: "waiting",
      watched: true,
    });
  });
  it("reads a stale automated lock on an old commit as a re-review, not a blocker", () => {
    // Re-requested lock on an older commit with an optional check failing.
    const p = phase(
      review({
        hostDecision: "changes-requested",
        verdicts: [{ login: "carol", state: "changes-requested", onHead: false }],
        requestedCount: 7,
      }),
      { reviewDecision: "changes-requested", checksState: "failing" },
    );
    expect(p).toMatchObject({
      kind: "waiting",
      rereview: ["carol"],
      notStarted: ["alice", "bob", "dave", "erin"],
      pending: 6,
      others: 4,
      optionalFailing: true,
    });
    // Unknown requiredness on a failing rollup stays with agents.
    expect(phase(review({ requiredChecksState: null }), { checksState: "failing" })).toBeNull();
    expect(prTone(pr({ review: review() }), [idle])).toBe("review");
  });
  it("waits for required or unknown checks without asking for reviewers when none are needed", () => {
    const clean = review({
      requested: [],
      requestedCount: 0,
      hostDecision: null,
      mergeState: "clean",
    });
    const pending = { checksState: "pending" as const };
    expect(phase(clean, pending)).toEqual({ kind: "ready" });
    for (const requiredChecksState of [null, "pending"] as const) {
      const review = { ...clean, requiredChecksState };
      expect(phase(review, pending)).toMatchObject({
        kind: "waiting",
        checksRunning: true,
        waitingSince: null,
      });
      expect(prTone(pr({ ...pending, review }), [idle])).toBe("review");
    }
    const pullRequests = [
      pr({ ...pending, review: { ...clean, requiredChecksState: "pending" } }),
      pr({ ...pending, review: review({ requiredChecksState: null }) }, { number: 2 }),
      pr({ ...pending, review: review() }, { number: 3 }),
      pr(pending, { number: 4 }),
    ];
    const group = groupWorkstreams(
      [thread("a", { tags: ["ws:Feature"], pullRequests })],
      accounts,
      now,
    ).workstreams[0]!;
    const prs = decodeSnapshot({
      name: "Feature",
      goal: "",
      members: [],
      prs: snapshotPrs(group.lanes),
    }).prs!;
    const activity = decodeActivity(coveredActivity(group.threads, group.prs, group.lanes));
    for (const [index, waitingOn] of ["checks", "checks-and-reviewers", "reviewers"].entries()) {
      expect(prs.find((p) => p.number === index + 1)).toMatchObject({
        status: "waiting",
        waitingOn,
      });
      expect(activity.prs[index]).toMatchObject({ phase: "waiting", waitingOn });
    }
    expect(prs.find((p) => p.number === 4)).not.toHaveProperty("waitingOn");
  });
  it("covers every phase a PR can sit in after babysit", () => {
    expect(phase(review({ requested: [], requestedCount: 0 }))).toEqual({ kind: "no-reviewers" });
    expect(
      phase(review({ hostDecision: "approved", mergeState: "clean", verdicts: humanApproval })),
    ).toEqual({
      kind: "ready",
    });
    expect(phase(review({ hostDecision: null, mergeState: "unstable", requested: [] }))).toEqual({
      kind: "ready",
    });
    // A bot's approval satisfies the host but is no review: still waiting, or nobody asked.
    expect(phase(review({ hostDecision: "approved", mergeState: "clean" }))).toMatchObject({
      kind: "waiting",
      notStarted: people,
      approved: [],
    });
    expect(phase(review({ hostDecision: "approved", mergeState: "clean", requested: [] }))).toEqual(
      { kind: "no-reviewers" },
    );
    expect(phase(review({ autoMergeEnabled: true }))).toEqual({
      kind: "queued",
      mergeQueue: false,
    });
    expect(phase(review({ inMergeQueue: true }))).toEqual({ kind: "queued", mergeQueue: true });
    expect(prTone(pr({ review: review({ inMergeQueue: true }) }), [idle])).toBe("moving");
    // No reviewer data (other hosts, older servers): a plain "In review" with no names or age.
    expect(reviewPhase(pr({}), [idle])).toMatchObject({
      kind: "waiting",
      waitingSince: null,
      notStarted: [],
    });
    expect(
      phase(
        review({
          requested: [{ login: "acme/search", kind: "team" }],
          verdicts: [
            { login: "alice", state: "approved", onHead: true },
            { login: "bob", state: "dismissed", onHead: false },
          ],
          commented: ["dave"],
        }),
      ),
    ).toMatchObject({
      approved: ["alice"],
      rereview: ["bob"],
      commented: ["dave"],
      notStarted: [],
      teams: ["acme/search"],
    });
    expect(
      reviewPhase(
        pr(
          { review: review() },
          {
            number: 2,
            stack: {
              kind: "native",
              id: "s",
              number: 9,
              url: "https://github.com/acme/app/stack/9",
              base: "main",
              layers: [
                { number: 1, headBranch: "a", state: "open" },
                { number: 2, headBranch: "b", state: "open" },
              ],
            },
          },
        ),
        [idle],
      ),
    ).toEqual({ kind: "stacked", below: 1 });
  });
  it("leaves PRs with agents or real blockers to Working", () => {
    expect(phase(review(), {}, [thread("w", { working: true })])).toBeNull();
    expect(phase(review(), {}, [thread("q", { waiting: true })])).toBeNull();
    expect(phase(review({ requiredChecksState: "failing" }))).toBeNull();
    expect(phase(review({ mergeState: "dirty" }))).toBeNull();
    expect(
      phase(
        review({
          requested: [],
          verdicts: [{ login: "alice", state: "changes-requested", onHead: true }],
        }),
      ),
    ).toBeNull();
    expect(phase(review(), { isDraft: true })).toBeNull();
    // A re-requested reviewer's head verdict waits on them, not on agents.
    expect(
      phase(review({ verdicts: [{ login: "alice", state: "changes-requested", onHead: true }] })),
    ).toMatchObject({ kind: "waiting", rereview: ["alice"] });
    expect(phase(review({ hostDecision: "approved", mergeState: "behind" }))).toBeNull();
    expect(phase(review({ hostDecision: null, mergeState: "behind", requested: [] }))).toBeNull();
  });
  it("judges a PR by every thread linked to it and lists it once", () => {
    const stale = review({
      hostDecision: "changes-requested",
      verdicts: [{ login: "carol", state: "changes-requested", onHead: false }],
    });
    const done = thread("a", { tags: ["ws:Alpha"], settledAt: "2026-12-07T10:00:00Z" });
    const ready = pr({
      review: review({ hostDecision: "approved", mergeState: "clean", verdicts: humanApproval }),
    });
    const waiting = pr({ review: stale, reviewDecision: "changes-requested" }, { number: 2 });
    const quiet = groupWorkstreams(
      [
        { ...done, pullRequests: [ready, waiting] },
        thread("b", { tags: ["ws:Beta"], pullRequests: [ready] }),
        thread("u", { pullRequests: [pr({ review: stale }, { number: 3 }), waiting] }),
        thread("z", {
          snoozed: true,
          pullRequests: [
            pr(
              {
                review: review({
                  hostDecision: "approved",
                  mergeState: "clean",
                  verdicts: humanApproval,
                }),
              },
              { number: 4 },
            ),
          ],
        }),
      ],
      accounts,
      now,
    );
    expect(quiet.needsYouPrs.map((l) => l.pr.number)).toEqual([1]);
    expect(quiet.needsYouCount).toBe(1);
    expect(
      quiet.workstreams.find((w) => w.name === "Alpha")?.inReview.map((l) => l.pr?.number),
    ).toEqual([2]);
    expect(quiet.ungroupedInReview.map((l) => l.pr.number)).toEqual([3]);
    expect(
      groupWorkstreams(
        [thread("interrupted", { interrupted: true, pullRequests: [waiting] })],
        accounts,
        now,
      ).ungroupedInReview,
    ).toEqual([]);
    // A stale lock is not something agents can fix, so no babysit offer.
    expect(
      unattendedPrs([{ ...done, settledAt: null, pullRequests: [waiting] }], accounts),
    ).toEqual([]);
    const busy = groupWorkstreams(
      [
        { ...done, pullRequests: [ready] },
        thread("b", { tags: ["ws:Beta"], working: true, pullRequests: [ready] }),
      ],
      accounts,
      now,
    );
    expect(busy.needsYouPrs).toEqual([]);
    // The brief follows the page: Beta's agent owns the PR, so Alpha's brief says agents.
    const alpha = busy.workstreams.find((w) => w.name === "Alpha")!;
    expect(coveredActivity(alpha.threads, alpha.prs, alpha.lanes).prs[0]?.phase).toBe("agents");
    expect(alpha.lanes[0]?.move).toBe("agents");
    expect(laneMove(alpha.lanes[0]!)).toBe("agents");
    // A fresh blocker on settled work comes back to Working instead of hiding in Not active.
    const blocked = groupWorkstreams(
      [{ ...done, pullRequests: [pr({ review: review({ requiredChecksState: "failing" }) })] }],
      accounts,
      now,
    ).workstreams[0]!;
    expect([blocked.section, blocked.tone]).toEqual(["working", "blocked"]);
  });
  it("reads one review status line from host facts, with bots never counted", () => {
    const facts = {
      checksSettledAt: "2026-12-07T08:00:00Z",
      openThreads: { count: 0, lastReplyAt: null },
    };
    const status = (
      r: Partial<ReturnType<typeof review>> = {},
      snap: Partial<NonNullable<ThreadPullRequestLink["snapshot"]>> = {},
    ) => reviewStatus(pr({ checksState: "passing", review: review({ ...facts, ...r }), ...snap }));
    const requested = { kind: "requested", at: "2026-12-07T09:00:00Z" };
    const passed = { kind: "checks-passed", at: "2026-12-07T08:00:00Z" };
    // Six people asked, only bots reviewed (counted as others), and
    // a bot's approval made the host call it approved and mergeable.
    const six = ["a", "b", "c", "d", "e", "f"].map((login) => ({ login, kind: "user" as const }));
    expect(
      status({
        requested: six,
        requestedCount: 6,
        otherReviewerCount: 3,
        hostDecision: "approved",
        mergeState: "clean",
      }),
    ).toEqual([{ kind: "not-started" }, requested, passed]);
    expect(
      status({
        verdicts: [
          { login: "alice", state: "changes-requested", onHead: true, at: "2026-12-07T11:00:00Z" },
        ],
        requested: [],
      }),
    ).toEqual([{ kind: "changes", who: "alice", more: 0, at: "2026-12-07T11:00:00Z" }]);
    expect(
      status({
        // A requested review bot is never one of the people it waits on.
        requested: [
          { login: "copilot-pull-request-reviewer", kind: "bot" },
          { login: "bob", kind: "user" },
          { login: "dave", kind: "user" },
        ],
        requestedCount: 3,
        verdicts: [
          { login: "alice", state: "approved", onHead: true, at: "2026-12-07T10:00:00Z" },
          { login: "erin", state: "approved", onHead: true, at: "2026-12-07T11:00:00Z" },
        ],
      }),
    ).toEqual([
      { kind: "approved", who: "erin", more: 1, at: "2026-12-07T11:00:00Z" },
      { kind: "waiting-on", count: 2 },
    ]);
    // One approval does not hide the re-review another reviewer still owes.
    expect(
      status({
        requested: [
          { login: "bob", kind: "user" },
          { login: "dave", kind: "user" },
        ],
        requestedCount: 2,
        verdicts: [
          { login: "alice", state: "approved", onHead: true, at: "2026-12-07T10:00:00Z" },
          { login: "bob", state: "changes-requested", onHead: false },
        ],
      }),
    ).toEqual([
      { kind: "approved", who: "alice", more: 0, at: "2026-12-07T10:00:00Z" },
      { kind: "rereview", who: ["bob"] },
      { kind: "waiting-on", count: 1 },
    ]);
    expect(status({ requiredChecksState: "pending" }, { checksState: "pending" })).toEqual([
      { kind: "checks-running" },
      requested,
    ]);
    expect(
      status(
        { requiredChecksState: "pending", requested: [], requestedCount: 0 },
        { checksState: "pending" },
      ),
    ).toEqual([{ kind: "checks-running" }]);
    const threads = { count: 3, lastReplyAt: "2026-12-07T10:00:00Z" };
    expect(status({ commented: ["dave"], openThreads: threads })).toEqual([
      { kind: "threads", ...threads },
      { kind: "waiting-on", count: 5 },
    ]);
    expect(status({ requested: [], requestedCount: 0 })).toEqual([
      { kind: "no-reviewers" },
      passed,
    ]);
    // Today's labels stay for other blockers, drafts, closed and merged PRs, and older servers.
    expect(status({ requiredChecksState: "failing" }, { checksState: "failing" })).toBeNull();
    expect(status({ mergeState: "dirty" })).toBeNull();
    expect(status({}, { isDraft: true })).toBeNull();
    expect(status({}, { state: "merged" })).toBeNull();
    expect(status({}, { state: "closed" })).toBeNull();
    expect(reviewStatus(pr({ checksState: "passing", review: review() }))).toBeNull();
    expect(reviewStatus(pr({ checksState: "passing" }))).toBeNull();
    // Nobody has started: listed first among the PRs waiting on reviewers.
    const started = pr({ review: review({ ...facts, commented: ["zed"] }) }, { number: 2 });
    const untouched = pr({ review: review(facts) }, { number: 3 });
    const lanes = groupWorkstreams(
      [thread("a", { tags: ["ws:Alpha"], pullRequests: [started, untouched] })],
      accounts,
      now,
    ).workstreams[0]!.lanes;
    expect(lanes.map((l) => [l.pr?.number, l.move])).toEqual([
      [3, "reviewers"],
      [2, "reviewers"],
    ]);
  });
  it("marks agent-owned PRs so briefs notice the hand-off to reviewers", () => {
    const t = thread("a", { tags: ["ws:Alpha"] });
    const p = pr({ review: review() });
    const agents = coveredActivity([{ ...t, working: true, pullRequests: [p] }], [p]);
    const waiting = coveredActivity([{ ...t, pullRequests: [p] }], [p]);
    expect(agents.prs[0]?.phase).toBe("agents");
    expect(waiting.prs[0]?.phase).toBe("waiting");
    expect(sameActivity(agents, waiting)).toBe(false);
    const phased = {
      ...waiting,
      prs: waiting.prs.map(({ waitingOn: _, ...rest }) => rest),
    };
    expect(sameActivity(phased, waiting)).toBe(true);
    const legacy = { ...phased, prs: phased.prs.map(({ phase: _, ...rest }) => rest) };
    expect(sameActivity(legacy, waiting)).toBe(true);
  });
  it("counts waiting days on weekdays only", () => {
    // Friday 2026-12-04 → Monday 2026-12-07 is one working day.
    expect(workingDaysSince("2026-12-04T15:00:00", Date.parse("2026-12-07T09:00:00"))).toBe(1);
    expect(workingDaysSince("2026-12-07T08:00:00", Date.parse("2026-12-07T18:00:00"))).toBe(0);
    // A Friday request seen on Sunday is zero working days but not "today".
    expect(workingDaysSince("2026-12-04T15:00:00", Date.parse("2026-12-06T09:00:00"))).toBe(0);
    expect(isLocalToday("2026-12-04T15:00:00", Date.parse("2026-12-06T09:00:00"))).toBe(false);
  });
});

it("asks for a goal line only when the owner says something new", () => {
  const digest = (id: string, ownerMessages: string[], lastAssistant = "") => ({
    environmentId: env,
    threadId: ThreadId.make(id),
    title: id,
    messageCount: 2,
    latestMessageId: "m",
    firstUser: "Build the thing",
    lastUser: ownerMessages.at(-1) ?? "",
    ownerMessages,
    lastAssistant,
    finished: true,
  });
  const threads = [
    thread("a"),
    thread("sub", { excluded: true }),
    thread("cron", { scheduled: true }),
  ];
  const plan = (patch: Partial<Parameters<typeof goalLinePlan>[0]> = {}) =>
    goalLinePlan({
      threads,
      digests: [digest("a", ["Build the thing"])],
      lines: new Map(),
      read: new Set([JSON.stringify([env, "a"])]),
      attempts: new Map(),
      now,
      ...patch,
    });
  // Stored lines are read before anything is labelled.
  expect(plan({ read: new Set() })).toEqual({
    label: [],
    read: [{ environmentId: env, threadId: "a" }],
  });
  const [first] = plan().label;
  expect(plan().label.map((t) => t.threadId)).toEqual(["a"]);
  const lines = new Map([
    [
      JSON.stringify([env, "a"]),
      { environmentId: env, threadId: ThreadId.make("a"), goal: "Build", covers: first!.covers },
    ],
  ]);
  // Agent output alone changes nothing; a new owner message does.
  expect(plan({ lines, digests: [digest("a", ["Build the thing"], "Done.")] }).label).toEqual([]);
  expect(
    plan({ lines, digests: [digest("a", ["Build the thing", "Now ship it"])] }).label,
  ).toHaveLength(1);
  // A failed attempt is not retried for ten minutes.
  const attempts = new Map([
    [JSON.stringify([env, "a"]), { covers: first!.covers, at: now - 60_000 }],
  ]);
  expect(plan({ attempts }).label).toEqual([]);
  expect(plan({ attempts, now: now + 600_000 }).label).toHaveLength(1);
});

it("folds ungrouped threads under a suggestion until too few are left to act on", () => {
  const ref = (id: string) => ({ environmentId: env, threadId: ThreadId.make(id) });
  const line = (id: string, goal: string) =>
    [JSON.stringify([env, id]), { ...ref(id), goal, covers: "c" }] as const;
  const loose = [
    thread("a"),
    thread("b", { waiting: true }),
    thread("kept-out", { tags: ["ws:-"] }),
    thread("no-line"),
  ];
  const { workstreams } = groupWorkstreams([thread("member", { tags: ["ws:Billing"] })], [], now);
  const goalLines = new Map([
    line("a", "Fix refunds"),
    line("b", "Add invoices"),
    line("kept-out", "Chat"),
  ]);
  const plan = suggestionPlan({ ungrouped: loose, workstreams, goalLines, workstreamGoals: {} });
  // Only threads the owner has neither placed nor kept out, and only once they state a goal.
  expect(plan.threads.map((t) => t.threadId)).toEqual(["a", "b"]);
  expect(plan.existing).toEqual([{ name: "Billing", goal: "" }]);
  // A personal chat carries no project, so only its effort can group it.
  expect(
    suggestionPlan({
      ungrouped: [thread("chat", { personal: true, project: "No project" })],
      workstreams,
      goalLines: new Map([line("chat", "Plan a trip")]),
      workstreamGoals: {},
    }).threads,
  ).toEqual([{ ...ref("chat"), goal: "Plan a trip", project: "" }]);
  // Past the cut, activity that only reorders the list changes what is sent but not `covers`.
  const pad = (n: number) => String((n + 60) % 60).padStart(2, "0");
  const many = Array.from({ length: 301 }, (_, i) =>
    thread(`m${i}`, { updatedAt: `2026-12-07T10:${pad(10 - Math.ceil(i / 60))}:${pad(-i % 60)}Z` }),
  );
  const manyLines = new Map(many.map((t) => line(t.threadId, "Goal")));
  const cut = suggestionPlan({
    ungrouped: many,
    workstreams,
    goalLines: manyLines,
    workstreamGoals: {},
  });
  const bumped = suggestionPlan({
    ungrouped: many.with(300, { ...many[300]!, updatedAt: "2026-12-07T11:00:00Z" }),
    workstreams,
    goalLines: manyLines,
    workstreamGoals: {},
  });
  expect(cut.threads).toHaveLength(300);
  expect(bumped.threads[0]!.threadId).toBe("m300");
  expect(bumped.covers).toBe(cut.covers);
  expect(
    suggestionPlan({
      ungrouped: loose.toReversed(),
      workstreams,
      goalLines,
      workstreamGoals: {},
    }).covers,
  ).toBe(plan.covers);
  expect(
    suggestionPlan({
      ungrouped: loose,
      workstreams,
      goalLines: new Map([...goalLines, line("a", "Rework refunds")]),
      workstreamGoals: {},
    }).covers,
  ).not.toBe(plan.covers);
  const map = (ungrouped: readonly WorkstreamThread[]) =>
    goalMap({
      workstreams,
      ungrouped,
      goalLines: new Map(),
      workstreamGoals: {},
      subagents: new Map(),
      runningSubagents: new Set(),
      unnamedRunning: new Map(),
      suggestions: [
        {
          id: "s1",
          name: "Payments",
          goal: "Get paid",
          source: "model",
          threads: [ref("a"), ref("b")],
        },
        { id: "s2", name: "Billing", goal: "", source: "project", threads: [ref("no-line")] },
      ],
    }).open;
  expect(map(loose).map((n) => [n.level, n.label, n.tone, n.children.map((c) => c.label)])).toEqual(
    [
      ["suggested", "Payments", "you", ["b", "a"]],
      ["workstream", "Billing", "idle", ["member"]],
      ["suggested", "Billing", "idle", ["no-line"]],
      ["thread", "kept-out", "idle", []],
    ],
  );
  expect(map(loose).find((n) => n.label === "Billing" && n.suggestion)?.suggestion?.joins).toBe(
    true,
  );
  // Accepting part of a new group leaves one thread, which is a loose thread again.
  expect(
    map(loose.filter((t) => t.threadId !== "b"))
      .filter((n) => n.level !== "workstream")
      .map((n) => [n.level, n.label]),
  ).toEqual([
    ["suggested", "Billing"],
    ["thread", "a"],
    ["thread", "kept-out"],
  ]);
});
