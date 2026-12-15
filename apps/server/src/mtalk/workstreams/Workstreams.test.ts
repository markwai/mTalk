import {
  fromRunner,
  decodeJsonReply,
} from "@t3tools/provider-core/server/textGenerationOperations";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as FileSystem from "effect/FileSystem";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as Stream from "effect/Stream";
import { describe, it, expect } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EventId,
  ScheduledTaskId,
  ProjectId,
  MessageId,
  TextGenerationError,
  ProviderInstanceId,
  ProviderDriverKind,
  EnvironmentId,
  ThreadId,
  ThreadPullRequestLink,
  WorkstreamDigest,
  WorkstreamError,
  WorkstreamThread,
  WorkstreamBrief,
  type ServerProvider,
  type WorkstreamActivity,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { codexRateLimitsToLimits } from "../../provider/codexUsageLimits.ts";
import { claudeUsageResponseToLimits } from "../../provider/claudeUsageLimits.ts";
import * as ProviderRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as Settings from "../../serverSettings.ts";
import * as Config from "../../config.ts";
import * as Identity from "../../environment/ServerEnvironment.ts";
import * as Projects from "../../orchestration-v2/ProjectStore.ts";
import * as SourceControl from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as TextGenerators from "../../textGeneration/TextGenerators.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as Organizer from "./WorkstreamOrganizer.ts";
import { handlers } from "./rpc.ts";
import { cheapModelStatus, signedInAccounts } from "./cheapModels.ts";
import { readEvidence, readDigests, stepHint } from "./WorkstreamEvidence.ts";
import { WorkstreamDb } from "./WorkstreamDb.ts";

const decodePr = Schema.decodeSync(ThreadPullRequestLink);
const decodeDigest = Schema.decodeEffect(WorkstreamDigest);
const decodeBrief = Schema.decodeSync(WorkstreamBrief);
const decodeThread = Schema.decodeEffect(WorkstreamThread);
const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    ...DEFAULT_SERVER_SETTINGS.providerInstances,
    antigravity: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
  },
};
const checkedAt = "2026-12-07T12:00:00Z";
const now = Date.parse(checkedAt);
const nativeLimits = codexRateLimitsToLimits({
  checkedAt,
  snapshot: { primary: { usedPercent: 10 } },
});
function provider(index: number, patch: Partial<ServerProvider> = {}): ServerProvider {
  const c = [
    { driver: "codex", model: "gpt-5.4-mini", type: "chatgpt" },
    { driver: "claudeAgent", model: "claude-haiku-4-5", type: "pro" },
    { driver: "antigravity", model: "gemini-3.8-flash", type: "oauth-personal" },
  ][index]!;
  return {
    instanceId: ProviderInstanceId.make(c.driver),
    driver: ProviderDriverKind.make(c.driver),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated", type: c.type },
    ...(c.driver === "codex" ? { usageLimits: nativeLimits } : {}),
    version: null,
    checkedAt,
    models: [{ slug: c.model, name: c.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    ...patch,
  };
}
describe("cheap workstream models", () => {
  it("applies Claude's scoped weekly allowance only to the named model", () => {
    const fableReset = "2026-12-12T00:00:00.000Z";
    const usageLimits = claudeUsageResponseToLimits({
      checkedAt,
      response: {
        rate_limits_available: true,
        rate_limits: {
          seven_day: { utilization: 10, resets_at: fableReset },
          model_scoped: [{ display_name: "Fable", utilization: 100, resets_at: fableReset }],
        },
      },
    }).limits;
    const claude = provider(1, { usageLimits });
    const haiku = claude.models[0]!;
    const models = [haiku, { ...haiku, name: "Fable", slug: "claude-fable-5-2" }];
    expect(cheapModelStatus([{ ...claude, models }], settings, now)).toMatchObject({
      state: "ready",
      model: haiku.name,
      models: [
        { reason: null, unavailableUntil: null },
        { reason: "quota", unavailableUntil: fableReset },
      ],
    });
  });
  it.each([
    [7200, "2026-12-07T14:00:00.000Z"],
    [1800, "2026-12-07T13:00:00.000Z"],
    [null, null],
  ] as const)("waits for both Codex allowances (secondary reset offset %s)", (seconds, until) => {
    const usageLimits = codexRateLimitsToLimits({
      checkedAt,
      snapshot: {
        primary: { usedPercent: 100, resetsAt: now / 1000 + 3600 },
        secondary: { usedPercent: 100, resetsAt: seconds === null ? null : now / 1000 + seconds },
        individualLimit: { remainingPercent: 0, resetsAt: now / 1000 + 86_400 },
      },
    });
    const codex = provider(0, { usageLimits });
    expect(cheapModelStatus([codex, provider(1)], settings, now)).toMatchObject({
      state: "paused",
      model: codex.models[0]!.name,
      unavailableUntil: until,
    });
  });
  it("requires a native plan window before using a ChatGPT login automatically", () => {
    for (const usageLimits of [
      undefined,
      { ...nativeLimits, windows: [] },
      codexRateLimitsToLimits({
        checkedAt,
        snapshot: { individualLimit: { remainingPercent: 90, resetsAt: now / 1000 + 86_400 } },
      }),
      { ...nativeLimits, needsUsageAccess: true as const },
      { ...nativeLimits, unavailable: { reason: "unsupported" as const } },
      { ...nativeLimits, unavailable: { reason: "probeFailed" as const } },
    ]) {
      const snapshot = provider(0, { usageLimits });
      const pin = { instanceId: snapshot.instanceId, model: snapshot.models[0]!.slug };
      expect(cheapModelStatus([snapshot], settings, now)).toMatchObject({
        state: "unconfigured",
        selection: null,
        models: [{ selection: pin, economical: false }],
      });
      expect(
        cheapModelStatus([snapshot], { ...settings, workstreamModelSelection: pin }, now),
      ).toMatchObject({ state: "ready", selection: pin });
    }
  });
  it("recognizes advertised Antigravity Flash effort IDs without accepting arbitrary suffixes", () => {
    const snapshot = provider(2);
    const models = ["high", "medium", "low", "unknown"].map((effort) => ({
      ...snapshot.models[0]!,
      slug: `gemini-3.8-flash-${effort}`,
    }));
    expect(
      cheapModelStatus([{ ...snapshot, models }], settings, now)
        .models?.filter((m) => m.economical)
        .map((m) => m.selection.model),
    ).toEqual(["gemini-3.8-flash-high", "gemini-3.8-flash-medium", "gemini-3.8-flash-low"]);
  });
  it.effect("rechecks billing and rejects unsafe or stale pins before invoking a runner", () =>
    Effect.gen(function* () {
      for (const [driver, model, state] of [
        ["codex", "gpt-5.4-mini", "unconfigured"],
        ["acpRegistry", "vendor/small", "paused"],
        ["opencode", "vendor/small", "paused"],
        ["pi", "vendor/retired", "paused"],
        ["pi", "vendor/small", "ready"],
        ["cursor", "small", "ready"],
      ] as const) {
        const instanceId = ProviderInstanceId.make("work");
        const slug = model === "vendor/retired" ? "vendor/small" : model;
        const snapshot = provider(0, {
          instanceId,
          driver: ProviderDriverKind.make(driver),
          auth: { status: "authenticated", type: driver === "codex" ? "chatgpt" : driver },
          usageLimits: undefined,
          models: [{ slug, name: slug, isCustom: false, capabilities: null }],
        });
        const modelSelection = { instanceId, model };
        const config = {
          providerInstances: { [instanceId]: { driver: snapshot.driver, enabled: true } },
          workstreamModelSelection: driver === "codex" ? null : modelSelection,
        };
        const status = cheapModelStatus([snapshot], { ...settings, ...config }, now);
        expect(status.state, driver).toBe(state);
        if (driver === "acpRegistry" || driver === "opencode") {
          expect(status.models).toEqual([]);
          expect(status.selection).toEqual(modelSelection);
        }
        const calls: string[] = [];
        const instance = {
          instanceId,
          snapshot: { getSnapshot: Effect.succeed(snapshot) },
          textGeneration: fromRunner("WorkstreamTest", (request) => {
            calls.push(request.modelSelection.model);
            return decodeJsonReply(request, "WorkstreamTest", "{}");
          }),
        } as ProviderInstance;
        const service = yield* TextGeneration.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderInstanceRegistry)({
                listInstances: Effect.succeed([instance]),
                getInstance: () => Effect.succeed(instance),
              }),
              Settings.layerTest(config),
              Layer.mock(TextGenerators.TextGenerators)({}),
              Layer.mock(SourceControl.SourceControlProviderRegistry)({}),
              ProviderInstallationGate.layer,
            ),
          ),
        );
        const result = yield* service
          .generateWorkstreamJson({
            modelSelection,
            cwd: "/tmp",
            prompt: "Sort",
            outputSchema: Schema.Struct({}),
          })
          .pipe(Effect.result);
        expect(result._tag, driver).toBe(state === "ready" ? "Success" : "Failure");
        expect(calls, driver).toEqual(state === "ready" ? [model] : []);
      }
    }),
  );
  it("recognizes only paid Claude subscriptions on first-party, unshared accounts", () => {
    const auto = (auth: Omit<ServerProvider["auth"], "status">) =>
      cheapModelStatus(
        [provider(1, { auth: { status: "authenticated", ...auth } })],
        settings,
        now,
      );
    for (const type of [
      "pro",
      "max",
      "max5",
      "max20",
      "maxplan",
      "team",
      "enterprise",
      "claude_pro_subscription",
      "claude_max_subscription",
      "Claude Max 5x Subscription",
      "claude-max-20x-subscription",
      "claude_team_subscription",
      "claude_enterprise_subscription",
    ]) {
      expect(auto({ type }).state, type).toBe("ready");
    }
    for (const auth of [
      {},
      { type: "free" },
      { type: "claude_free_subscription" },
      { type: "claude_max_50x_subscription" },
      { type: "apiKey" },
      { type: "max", endpoint: "https://example.com" },
      { type: "max", subscriptionSharing: true },
    ]) {
      expect(auto(auth)).toMatchObject({ state: "unconfigured", models: [{ economical: false }] });
    }
  });
  it("discovers economical signed-in text models and preserves an unavailable choice", () => {
    const custom = provider(0, { instanceId: ProviderInstanceId.make("work") });
    const list = [provider(2), provider(1), custom];
    expect(
      cheapModelStatus(
        list,
        {
          ...settings,
          providerInstances: {
            ...settings.providerInstances,
            [custom.instanceId]: { driver: custom.driver, enabled: true },
          },
        },
        now,
      ).selection,
    ).toEqual({ instanceId: custom.instanceId, model: "gpt-5.4-mini" });
    expect(cheapModelStatus([provider(2), provider(1)], settings, now).model).toBe(
      "claude-haiku-4-5",
    );
    expect(cheapModelStatus([provider(2)], settings, now).model).toBe("gemini-3.8-flash");
    expect(cheapModelStatus([], settings, now).state).toBe("unconfigured");
    for (const patch of [
      { enabled: false },
      { models: [] },
      { installed: false },
      { auth: { status: "unauthenticated" as const } },
      { auth: { status: "unknown" as const } },
      { supportsTextGeneration: false },
      {
        models: [
          {
            slug: "gpt-6-luna",
            name: "Luna",
            isCustom: false,
            capabilities: null,
            supportsTextGeneration: false,
          },
        ],
      },
    ])
      expect(cheapModelStatus([provider(0, patch)], settings, now).state).toBe("unconfigured");
    expect(cheapModelStatus([provider(0, { status: "error" })], settings, now).state).toBe(
      "paused",
    );
    const outage = provider(0, { status: "error" });
    expect(cheapModelStatus([outage, provider(1)], settings, now)).toMatchObject({
      state: "ready",
      model: "claude-haiku-4-5",
    });
    const resetsAt = "2026-12-08T00:00:00.000Z";
    const exhausted = provider(0, {
      usageLimits: codexRateLimitsToLimits({
        checkedAt,
        snapshot: { secondary: { usedPercent: 100, resetsAt: Date.parse(resetsAt) / 1000 } },
      }),
    });
    expect(cheapModelStatus([exhausted], settings, now).unavailableUntil).toBe(resetsAt);
    const pin = { instanceId: exhausted.instanceId, model: exhausted.models[0]!.slug };
    expect(cheapModelStatus([provider(2), provider(1), exhausted], settings, now)).toMatchObject({
      state: "paused",
      selection: pin,
    });
    const pinned = { ...settings, workstreamModelSelection: pin };
    expect(cheapModelStatus([exhausted, provider(1)], pinned, now)).toMatchObject({
      state: "paused",
      selection: pin,
    });
    expect(cheapModelStatus([provider(1)], pinned, now)).toMatchObject({
      state: "paused",
      selection: pin,
    });
    expect(cheapModelStatus([exhausted], pinned, now + 86_400_000).state).toBe("ready");
    expect(
      cheapModelStatus(
        [provider(0)],
        {
          ...settings,
          providerModelPreferences: {
            [pin.instanceId]: { hiddenModels: [pin.model], modelOrder: [] },
          },
        },
        now,
      ).models,
    ).toEqual([]);
    const metered = provider(0, { auth: { status: "authenticated", type: "apiKey" } });
    expect(cheapModelStatus([metered], settings, now)).toMatchObject({
      state: "unconfigured",
      models: [{ economical: false }],
    });
    expect(cheapModelStatus([metered], pinned, now)).toMatchObject({
      state: "ready",
      selection: pin,
    });
    expect(
      cheapModelStatus([provider(0)], { ...settings, workstreamModelSelection: "manual" }, now)
        .selection,
    ).toBeNull();
    expect(
      cheapModelStatus(
        [
          provider(0, {
            models: [{ slug: "expensive", name: "Expensive", isCustom: false, capabilities: null }],
          }),
        ],
        settings,
        now,
      ).selection?.model,
    ).toBeUndefined();
  });
});
it("counts authenticated source-control accounts across hosts, including legacy single-account snapshots", () => {
  const auth = {
    status: "authenticated" as const,
    account: Option.some("Owner"),
    host: Option.some("github.com"),
    detail: Option.none<string>(),
  };
  expect(
    signedInAccounts([
      auth,
      {
        ...auth,
        status: "unauthenticated",
        accounts: [
          { host: "gitlab.com", account: "other", active: false, authenticated: true },
          { host: "github.com", account: "signed-out", active: true, authenticated: false },
        ],
      },
    ]),
  ).toEqual(["github.com/owner", "gitlab.com/other"]);
});
const env = EnvironmentId.make("test-machine");
const activity: WorkstreamActivity = {
  threads: [{ key: '["test-machine","t"]', messageCount: 2, latestMessageId: "m2", waiting: true }],
  prs: [],
};
it("persists real brief records and refuses duplicates, the ten-minute floor and concurrent leases", () => {
  const db = new WorkstreamDb(":memory:");
  try {
    const brief = decodeBrief({
      name: "Feature",
      goal: "Goal",
      where: "Here",
      nextStep: "Next",
      replies: [],
      model: "Luna",
      writtenAt: now,
      activity,
    });
    expect(db.claim("Feature", "a", now, activity)).toBe(true);
    expect(db.claim("Feature", "b", now, activity, true)).toBe(false);
    db.saveBrief(brief);
    db.release("Feature", "a", true);
    expect(db.brief("Feature")).toEqual(brief);
    expect(db.claim("Feature", "b", now + 600000, activity)).toBe(false);
    const changed = { ...activity, prs: [{ key: "pr", state: "merged" }] };
    expect(db.claim("Feature", "b", now + 599999, changed)).toBe(false);
    expect(db.claim("Feature", "b", now + 600000, changed)).toBe(true);
    db.release("Feature", "b", true);
    expect(db.claim("Feature", "b", now + 1, activity, true)).toBe(true);
    db.release("Feature", "wrong-owner", true);
    expect(db.claim("Feature", "c", now + 2, changed)).toBe(false);
  } finally {
    db.close();
  }
});
it("keeps placement leases separate from every brief name", () => {
  const db = new WorkstreamDb(":memory:");
  try {
    for (const name of ["placement-run", "@placement", "__proto__", "constructor"]) {
      expect(db.claim(name, "brief", now, activity)).toBe(true);
      expect(db.claim("@placement", "placement", now, undefined, true)).toBe(true);
      db.release("@placement", "placement");
      db.release(name, "brief", true);
    }
  } finally {
    db.close();
  }
});
it("renames brief and goal rows, reads legacy identities exactly, and keeps the merge target's brief", () => {
  const db = new WorkstreamDb(":memory:");
  const brief = decodeBrief({
    name: "Feature",
    goal: "Real goal",
    where: "Here",
    nextStep: "Next",
    replies: [],
    model: "Luna",
    writtenAt: now,
    activity,
  });
  try {
    for (const [index, name] of ["Feature", "x".repeat(61), " Feature "].entries()) {
      db.saveBrief(decodeBrief({ ...brief, name }));
      db.saveGoal(name, "Stub goal");
      db.savePlacement({
        environmentId: env,
        threadId: ThreadId.make(`legacy-${index}`),
        name,
        model: "Luna",
        reason: "model",
        messageCount: 2,
      });
      expect(db.placements().some((p) => p.name === name)).toBe(true);
      expect(db.brief(name)?.name).toBe(name);
      const target = `Renamed ${index}`;
      db.saveBrief({ ...brief, name: target, goal: "Dissolved goal" });
      db.saveGoal(target, "Dissolved goal");
      db.rename(name, target);
      expect(db.brief(name)).toBeNull();
      expect(db.goal(name)).toBeNull();
      expect(db.brief(target)).toEqual({ ...brief, name: target });
      expect(db.goal(target)).toBe("Stub goal");
      db.rename(name, target);
      expect(db.brief(target)).toEqual({ ...brief, name: target });
      expect(db.goal(target)).toBe("Stub goal");
    }
    db.saveBrief(brief);
    db.saveGoal("Feature", "Target goal");
    db.rename("Renamed 0", "Feature", true);
    expect(db.brief("Feature")).toEqual(brief);
    expect(db.goal("Feature")).toBe("Target goal");
    expect(db.brief("Renamed 0")).toBeNull();
    db.saveGoal("Goal only", "No brief yet");
    db.rename("Goal only", "Goal renamed");
    expect(db.brief("Goal renamed")).toBeNull();
    expect(db.goal("Goal renamed")).toBe("No brief yet");
    db.rename("Feature", "Goal renamed", true);
    expect(db.brief("Goal renamed")).toEqual({ ...brief, name: "Goal renamed" });
    expect(db.goal("Goal renamed")).toBe("No brief yet");
    db.saveGoal("Reused", "Old goal");
    db.saveGoal("Reused", "New goal");
    expect(db.goal("Reused")).toBe("New goal");
    db.rename("Absent", "Goal renamed");
    expect(db.brief("Goal renamed")).toEqual({ ...brief, name: "Goal renamed" });
    expect(db.goal("Goal renamed")).toBe("No brief yet");
  } finally {
    db.close();
  }
});
const createEvidenceThread = Effect.fn("test.createEvidenceThread")(function* (
  id: string,
  projectId: ProjectId,
  parent: string | null = null,
  root = id,
  deleted = false,
) {
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const at = DateTime.makeUnsafe("2026-12-07T12:00:00Z");
  const threadId = ThreadId.make(id);
  yield* projection.apply({
    id: EventId.make(`create-${id}`),
    type: "thread.created",
    threadId,
    occurredAt: at,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: projectId,
      title: id,
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-luna" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: parent ? ThreadId.make(parent) : null,
        rootThreadId: ThreadId.make(root),
        relationshipToParent: id === "fork" ? "fork" : parent ? "subagent" : null,
      },
      forkedFrom: null,
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: deleted ? at : null,
    },
  });
});
const base = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Sqlite.layerMemory);
it.effect(
  "reads launch evidence, resolves subagent senders, skips deleted threads and bounds digests",
  () =>
    Effect.gen(function* () {
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const at = DateTime.makeUnsafe("2026-12-07T12:00:00Z");
      for (const [id, parent, root, deleted] of [
        ["root", null, "root", null],
        ["child", "root", "root", null],
        ["fork", "root", "root", null],
        ["fork-launch", null, "fork-launch", null],
        ["launched", null, "launched", null],
        ["scheduled", null, "scheduled", null],
        ["deleted", null, "deleted", "yes"],
      ] as const) {
        yield* createEvidenceThread(id, ProjectId.make("project"), parent, root, !!deleted);
      }
      const message = Effect.fn("test.message")(function* (
        id: string,
        thread: string,
        role: "user" | "assistant",
        text: string,
        extra: {
          senderThreadId?: import("@t3tools/contracts").ThreadId;
          scheduledTaskId?: import("@t3tools/contracts").ScheduledTaskId;
          createdBy?: "user" | "agent";
        } = {},
      ) {
        const threadId = ThreadId.make(thread);
        yield* projection.apply({
          id: EventId.make(`message-${id}`),
          type: "message.updated",
          threadId,
          occurredAt: at,
          payload: {
            id: MessageId.make(id),
            threadId,
            runId: null,
            nodeId: null,
            role,
            text,
            attachments: [],
            streaming: false,
            createdBy: "user",
            creationSource: "web",
            createdAt: at,
            updatedAt: at,
            ...extra,
          },
        });
      });
      yield* message("1", "launched", "user", "do this", {
        senderThreadId: ThreadId.make("child"),
        createdBy: "agent",
      });
      yield* message("2", "launched", "user", "code-architect " + "x".repeat(1000));
      yield* message("3", "launched", "assistant", "answer " + "y".repeat(1000));
      yield* message("5", "fork-launch", "user", "launched from fork", {
        senderThreadId: ThreadId.make("fork"),
        createdBy: "agent",
      });
      yield* message("4", "scheduled", "user", "run", {
        scheduledTaskId: ScheduledTaskId.make("task"),
      });
      // A scheduled task's prompt in an existing thread is not something the owner said.
      yield* message("6", "launched", "user", "nightly run", {
        scheduledTaskId: ScheduledTaskId.make("task"),
      });
      const evidence = yield* readEvidence(env);
      expect(evidence.find((e) => e.threadId === "launched")?.launchedBy?.threadId).toBe("root");
      expect(evidence.find((e) => e.threadId === "launched")?.stepHint).toBe("architect");
      expect(evidence.find((e) => e.threadId === "scheduled")?.scheduled).toBe(true);
      expect(evidence.find((e) => e.threadId === "fork-launch")?.launchedBy?.threadId).toBe("fork");
      expect(evidence.some((e) => e.threadId === "child" || e.threadId === "deleted")).toBe(false);
      expect(evidence.every((e) => !("text" in e))).toBe(true);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json='invalid json' WHERE thread_id='scheduled'`;
      expect(yield* readEvidence(env, [])).toEqual([]);
      const changed = yield* readEvidence(env, [ThreadId.make("launched")]);
      expect(changed).toHaveLength(1);
      expect(changed[0]?.stepHint).toBe("architect");
      expect(changed[0]?.launchedBy?.threadId).toBe("root");
      const [d] = yield* readDigests(env, [ThreadId.make("launched")]);
      expect(d?.messageCount).toBe(3);
      expect(d?.ownerMessages).toHaveLength(1);
      expect(d?.firstUser).toBe("do this");
      expect(d?.lastUser.length).toBe(600);
      expect(d?.lastAssistant.length).toBe(800);
      expect(stepHint("lab then full-send then babysit-pr")).toBe("full-send");
      for (const question of [
        "Why does the CI build fail?",
        "explain the data plan pricing page",
        "review changes to my resume",
        "review the PR",
        "babysit-pr",
      ]) {
        expect(stepHint(question), question).toBeUndefined();
      }
    }).pipe(Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(base)))),
);

it.effect(
  "runs placement and brief RPC handlers with a fake generator and preserves the old brief on failure",
  () =>
    Effect.gen(function* () {
      let calls = 0;
      const goalPrompts: string[] = [];
      let goalReply: string | null =
        '{"goals":[{"key":"1","goal":"  Ship the\\nfeature "},{"key":"2","goal":""}]}';
      const buildPrompts: string[] = [];
      let buildReply: string | null = JSON.stringify({
        name: "feature",
        goal: " Ship the\nfeature. ",
        keys: ["2", "2", "7", "01"],
        start: [
          { title: " Write the\nguide ", prompt: " Write the guide. " },
          { title: "Empty", prompt: " " },
          ...Array.from({ length: 6 }, (_, i) => ({ title: `T${i}`, prompt: `P${i}` })),
        ],
      });
      const suggestPrompts: string[] = [];
      let suggestGate: Deferred.Deferred<void> | undefined;
      let suggestEntered = yield* Deferred.make<void>();
      let suggestReply: string | null = JSON.stringify({
        workstreams: [
          { name: "payments", goal: " Get\npaid. ", keys: ["1", "2", "9"] },
          { name: "feature", goal: "Ship it", keys: ["3"] },
          { name: "Alone", goal: "One thread", keys: ["4", "2"] },
        ],
      });
      let routeReply = '{"target":"1","why":"It just replied"}';
      const routeEntered = yield* Deferred.make<void>();
      let routingAvailable = true;
      let lastRoutePrompt = "";
      let firstPlacementPrompt = "";
      let firstBriefPrompt = "";
      let lastPlacementPrompt = "";
      let fail = false;
      let generationError: TextGenerationError | undefined;
      let stall = false;
      const stalled = yield* Deferred.make<void>();
      let placementReply = JSON.stringify({
        workstreams: [
          { name: "Feature", goal: "Ship it", keys: ["1", "2"] },
          { name: "Solo", goal: "Alone", keys: ["3"] },
        ],
      });
      let gate: Deferred.Deferred<void> | undefined;
      const entered = yield* Deferred.make<void>();
      const fake = fromRunner(
        "WorkstreamTest",
        Effect.fn(function* (request) {
          if (generationError) return yield* generationError;
          if (request.prompt.startsWith("Write one goal line")) {
            goalPrompts.push(request.prompt);
            if (goalReply === null)
              return yield* new TextGenerationError({
                operation: "generateWorkstreamJson",
                detail: "test failure",
              });
            return yield* decodeJsonReply(request, "WorkstreamTest", goalReply);
          }
          if (request.prompt.startsWith("The owner describes work")) {
            buildPrompts.push(request.prompt);
            if (buildReply === null)
              return yield* new TextGenerationError({
                operation: "generateWorkstreamJson",
                detail: "test failure",
              });
            return yield* decodeJsonReply(request, "WorkstreamTest", buildReply);
          }
          if (request.prompt.startsWith("Suggest workstreams")) {
            suggestPrompts.push(request.prompt);
            if (suggestGate) {
              yield* Deferred.succeed(suggestEntered, undefined);
              yield* Deferred.await(suggestGate);
            }
            if (suggestReply === null)
              return yield* new TextGenerationError({
                operation: "generateWorkstreamJson",
                detail: "test failure",
              });
            return yield* decodeJsonReply(request, "WorkstreamTest", suggestReply);
          }
          calls++;
          if (request.prompt.startsWith("Route the owner")) {
            if (stall) {
              yield* Deferred.succeed(routeEntered, undefined);
              return yield* Effect.never;
            }
            if (fail)
              return yield* new TextGenerationError({
                operation: "generateWorkstreamJson",
                detail: "test failure",
              });
            lastRoutePrompt = request.prompt;
            return yield* decodeJsonReply(request, "WorkstreamTest", routeReply);
          }
          if (request.prompt.startsWith("Group")) {
            if (!firstPlacementPrompt) firstPlacementPrompt = request.prompt;
            lastPlacementPrompt = request.prompt;
          }
          if (!request.prompt.startsWith("Group") && !firstBriefPrompt)
            firstBriefPrompt = request.prompt;
          if (request.prompt.startsWith("Group"))
            expect(Schema.toJsonSchemaDocument(Schema.toType(request.outputSchema))).toMatchObject({
              schema: {
                type: "object",
                properties: {
                  workstreams: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: { name: { type: "string" }, goal: { type: "string" } },
                    },
                  },
                },
              },
            });
          if (stall) {
            yield* Deferred.succeed(stalled, undefined);
            return yield* Effect.never;
          }
          if (fail)
            return yield* new TextGenerationError({
              operation: "generateWorkstreamJson",
              detail: "test failure",
            });
          if (gate) {
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(gate);
          }
          return yield* decodeJsonReply(
            request,
            "WorkstreamTest",
            request.prompt.startsWith("Group")
              ? placementReply
              : '{"goal":"Ship it","where":"Ready","nextStep":"Review","replies":[{"key":"1","suggestions":["Go ahead"]},{"key":"unknown","suggestions":["Ignore"]}]}',
          );
        }),
      );
      const snapshot = provider(0);
      const registry = {
        listInstances: Effect.sync(() =>
          routingAvailable
            ? [{ snapshot: { getSnapshot: Effect.succeed(snapshot) } } as ProviderInstance]
            : [],
        ),
        listUnavailable: Effect.succeed([]),
        getInstance: () => Effect.undefined,
        streamChanges: Stream.empty,
        subscribeChanges: Effect.die("unused"),
      } satisfies ProviderRegistry.ProviderInstanceRegistry["Service"];
      let discoveries = 0;
      const source = {
        discover: Effect.sync(() => {
          discoveries++;
          return [];
        }),
      } as unknown as SourceControl.SourceControlProviderRegistry["Service"];
      const projectStore = {
        list: () => Effect.succeed([]),
      } as unknown as Projects.ProjectStoreV2["Service"];
      const identity = {
        getDescriptor: Effect.succeed({ environmentId: env }),
      } as Identity.ServerEnvironment["Service"];
      const service = yield* Organizer.make.pipe(
        Effect.provideService(ProviderRegistry.ProviderInstanceRegistry, registry),
        Effect.provideService(TextGeneration.TextGeneration, fake),
        Effect.provideService(SourceControl.SourceControlProviderRegistry, source),
        Effect.provideService(Projects.ProjectStoreV2, projectStore),
        Effect.provideService(Identity.ServerEnvironment, identity),
        Effect.provide(
          Layer.mergeAll(
            Settings.layerTest(),
            Config.layerTest("/private/tmp", { prefix: "mtalk-workstreams-test-" }),
          ),
        ),
      );
      const rpc = yield* handlers.pipe(
        Effect.provideService(Organizer.WorkstreamOrganizer, service),
      );
      const linkedPr = (
        number: number,
        source: ThreadPullRequestLink["source"],
        login: string | null,
      ) =>
        decodePr({
          host: "github.com",
          repository: "acme/app",
          number,
          url: `https://github.com/acme/app/pull/${number}`,
          source,
          linkedAt: "2026-12-07T10:00:00Z",
          stack: null,
          snapshot: {
            state: "open",
            title: "PR",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            syncedAt: "2026-12-07T10:00:00Z",
            updatedAt: null,
            author: login ? { login, name: null, avatarUrl: null } : null,
          },
        });
      const t = yield* decodeThread({
        environmentId: env,
        threadId: ThreadId.make("t"),
        title: "Feature",
        project: "App",
        repository: "acme/app",
        defaultBranch: "main",
        branch: null,
        worktreePath: null,
        tags: [],
        personal: false,
        excluded: false,
        scheduled: false,
        settledAt: null,
        updatedAt: "2026-12-07T00:00:00Z",
        snoozed: false,
        waiting: false,
        reply: false,
        working: false,
        failed: false,
        plan: false,
        pullRequests: [
          linkedPr(1, "created", null),
          linkedPr(2, "manual", "other"),
          linkedPr(3, "stack-dismissed", "owner"),
        ],
        messageCount: 2,
        latestMessageId: "m2",
        finished: true,
      });
      const t2 = { ...t, threadId: ThreadId.make("t2"), title: "Feature follow-up" };
      const t3 = { ...t, threadId: ThreadId.make("t3"), title: "Unrelated" };
      const firstRun = yield* rpc["mtalk.workstreams.place"]({
        threads: [t, t2, t3],
        digests: [],
        accounts: [],
      });
      // A new workstream needs two threads; the lone "Solo" proposal is recorded as none.
      expect(firstRun.placements.map((p) => [p.threadId, p.name])).toEqual([
        ["t", "Feature"],
        ["t2", "Feature"],
        ["t3", null],
      ]);
      expect(
        yield* rpc["mtalk.workstreams.place"]({ threads: [t], digests: [], accounts: [] }),
      ).toMatchObject({ placements: [], ran: false });
      expect(calls).toBe(1);
      expect(yield* service.briefRead("Feature")).toEqual({ brief: null, goal: "Ship it" });
      expect(firstRun.placements.find((p) => p.name === null)?.nameSet).toBe('["Feature"]');
      expect(firstRun.ran).toBe(true);
      expect(firstRun.nextAt).toBeGreaterThan(0);
      const context = JSON.parse(firstPlacementPrompt.split(". Threads: ")[1]!) as {
        key: string;
        links: string[];
        prs: { number: number }[];
      }[];
      expect(context.every((t) => !t.links.includes(t.key))).toBe(true);
      expect(context[0]?.prs.map((p) => p.number)).toEqual([1]);
      const digest = yield* decodeDigest({
        environmentId: env,
        threadId: t.threadId,
        title: t.title,
        messageCount: 2,
        latestMessageId: "m2",
        firstUser: "goal",
        lastUser: "goal",
        ownerMessages: [],
        lastAssistant: "ready",
        finished: true,
      });
      const input = { name: "Feature", activity, digests: [digest], prs: [], refresh: false };
      const brief = yield* rpc["mtalk.workstreams.brief.write"](input);
      expect(brief.brief?.goal).toBe("Ship it");
      expect(brief.brief?.replies).toEqual([
        { environmentId: env, threadId: t.threadId, suggestions: ["Go ahead"] },
      ]);
      expect(firstBriefPrompt).toContain('"key":"1"');
      expect(firstBriefPrompt).not.toContain('"threadId"');
      yield* rpc["mtalk.workstreams.brief.write"](input);
      expect(calls).toBe(2);
      expect(discoveries).toBe(0);
      yield* Effect.all([service.status(), service.status()], { concurrency: "unbounded" });
      expect(discoveries).toBe(1);
      yield* TestClock.adjust("10 minutes");
      yield* service.status();
      expect(discoveries).toBe(2);
      gate = yield* Deferred.make<void>();
      const [first, second] = yield* Effect.all(
        [
          rpc["mtalk.workstreams.brief.write"]({ ...input, refresh: true }),
          rpc["mtalk.workstreams.brief.write"]({ ...input, refresh: true }),
          Deferred.await(entered).pipe(Effect.andThen(Deferred.succeed(gate, undefined))),
        ],
        { concurrency: "unbounded" },
      );
      expect(first.brief?.goal).toBe("Ship it");
      expect(first.written).toBe(true);
      expect(second.written).toBe(false);
      expect(second.brief?.goal).toBe("Ship it");
      expect(calls).toBe(3);
      gate = undefined;
      fail = true;
      yield* Effect.flip(rpc["mtalk.workstreams.brief.write"]({ ...input, refresh: true }));
      expect((yield* rpc["mtalk.workstreams.brief.read"]({ name: "Feature" })).brief?.goal).toBe(
        "Ship it",
      );
      fail = false;
      yield* TestClock.adjust("2 minutes");
      const makeThread = (id: string) => ({ ...t, pullRequests: [], threadId: ThreadId.make(id) });
      const batch = [
        makeThread("case"),
        makeThread("reserved"),
        makeThread("omitted"),
        makeThread("invalid"),
        makeThread("new"),
        makeThread("new2"),
      ];
      placementReply = JSON.stringify({
        workstreams: [
          { name: " feature ", goal: "Existing goal", keys: ["1"] },
          { name: "ungrouped", goal: "Bad", keys: ["2"] },
          { name: 123, goal: "Bad", keys: ["4"] },
          { name: "  New/\\?#%  name  ", goal: " New\ngoal. ", keys: ["5", "6"] },
        ],
      });
      const anchor = { ...t, threadId: ThreadId.make("anchor"), tags: ["ws:Feature"] };
      const placed = yield* service.place({
        threads: [...batch, anchor],
        digests: [],
        accounts: [],
      });
      expect(placed.placements.map((p) => [p.threadId, p.name, p.messageCount])).toEqual([
        ["case", "Feature", 2],
        ["reserved", null, 2],
        ["omitted", null, 2],
        ["invalid", null, 2],
        ["new", "New name", 2],
        ["new2", "New name", 2],
      ]);
      expect((yield* service.briefRead("New name")).goal).toBe("New goal");
      expect(
        (yield* service.status()).placements.find((p) => p.threadId === "omitted")?.name,
      ).toBeNull();
      yield* service.forget([batch[0]!]);
      expect((yield* service.status()).placements.some((p) => p.threadId === "case")).toBe(false);
      // Whole-call failures preserve launch placements, and retries back off independently of the run lease.
      fail = true;
      yield* TestClock.adjust("2 minutes");
      const child = {
        ...makeThread("child"),
        launchedBy: { environmentId: env, threadId: anchor.threadId },
      };
      const inputPlace = {
        threads: [anchor, child, makeThread("failure")],
        digests: [],
        accounts: [],
      };
      const before = calls;
      expect(
        (yield* service.place(inputPlace)).placements.map((p) => [p.threadId, p.reason]),
      ).toEqual([["child", "rule"]]);
      expect((yield* service.status()).placements.some((p) => p.threadId === "child")).toBe(true);
      expect(calls).toBe(before + 1);
      yield* service.place(inputPlace);
      expect(calls).toBe(before + 1);
      yield* TestClock.adjust("2 minutes");
      yield* service.place(inputPlace);
      expect(calls).toBe(before + 2);
      yield* TestClock.adjust("2 minutes");
      yield* service.place(inputPlace);
      expect(calls).toBe(before + 2);
      yield* TestClock.adjust("8 minutes");
      yield* service.place(inputPlace);
      expect(calls).toBe(before + 3);
      yield* TestClock.adjust("10 minutes");
      yield* service.place(inputPlace);
      expect(calls).toBe(before + 3);
      yield* TestClock.adjust("50 minutes");
      fail = false;
      placementReply = '{"workstreams":[]}';
      yield* service.place(inputPlace);
      expect(calls).toBe(before + 4);
      yield* TestClock.adjust("2 minutes");
      fail = true;
      yield* service.place({
        ...inputPlace,
        threads: [...inputPlace.threads, makeThread("after-success")],
      });
      expect(calls).toBe(before + 5);
      yield* TestClock.adjust("1 hour");
      fail = false;
      yield* service.place({
        ...inputPlace,
        threads: [...inputPlace.threads, makeThread("reset-backoff")],
      });
      yield* TestClock.adjust("2 minutes");
      stall = true;
      const slowInput = { ...inputPlace, threads: [...inputPlace.threads, makeThread("timeout")] };
      const slow = yield* service.place(slowInput).pipe(Effect.forkScoped);
      yield* Deferred.await(stalled);
      yield* TestClock.adjust("3 minutes");
      yield* Fiber.join(slow);
      const afterTimeout = calls;
      stall = false;
      fail = false;
      yield* service.place(slowInput);
      expect(calls).toBe(afterTimeout);
      const routingSnapshot = {
        name: "Feature",
        goal: "Improve acme/app",
        members: [
          {
            environmentId: env,
            threadId: ThreadId.make("member"),
            projectId: null,
            title: "Layout",
            machine: "Mac",
            state: "idle",
            reply: true,
            lastUser: "Make idle rows clearer",
            lastAssistant: "The idle hint is ready",
            reachable: true,
          },
        ],
      };
      expect(yield* service.route(routingSnapshot, "Ship it", env)).toMatchObject({
        target: "member",
      });
      const member = routingSnapshot.members[0]!;
      const mixed = {
        ...routingSnapshot,
        members: [
          ...["settled", "snoozed", "awaiting approval", "archived"].map((state) => ({
            ...member,
            threadId: ThreadId.make(state),
            title: `Excluded ${state}`,
            state,
          })),
          {
            ...member,
            threadId: ThreadId.make("remote"),
            title: "Remote task",
            environmentId: EnvironmentId.make("other"),
          },
          {
            ...member,
            threadId: ThreadId.make("offline"),
            title: "Offline task",
            reachable: false,
          },
          {
            ...member,
            threadId: ThreadId.make("failed"),
            title: "Failed task",
            state: "failed",
            reply: false,
          },
          member,
        ],
      };
      expect(yield* service.route(mixed, "Ship it", env)).toMatchObject({ target: "member" });
      expect(lastRoutePrompt).toContain('"key":"1"');
      expect(lastRoutePrompt).toContain('"key":"2"');
      expect(lastRoutePrompt).toContain('"state":"failed"');
      expect(lastRoutePrompt).not.toContain('"state":"settled"');
      expect(lastRoutePrompt).not.toContain('"state":"snoozed"');
      expect(lastRoutePrompt).not.toContain("awaiting approval");
      expect(lastRoutePrompt).not.toContain('"key":"remote"');
      expect(lastRoutePrompt).not.toContain('"key":"offline"');
      expect(lastRoutePrompt).not.toContain('"key":"member"');
      expect(lastRoutePrompt).not.toContain("Excluded");
      expect(lastRoutePrompt).not.toContain("Remote task");
      expect(lastRoutePrompt).not.toContain("Offline task");
      yield* service.route(
        {
          ...routingSnapshot,
          members: Array.from({ length: 25 }, (_, index) => ({
            ...member,
            threadId: ThreadId.make(`bounded-${index}`),
            lastUser: "u".repeat(1500),
            lastAssistant: "a".repeat(2000),
            branch: "b".repeat(100),
            prs: Array.from({ length: 15 }, (_, index) => index + 1),
            updatedAt: "invalid date",
          })),
        },
        "m".repeat(3000),
        env,
      );
      expect(lastRoutePrompt).toContain('"key":"20"');
      expect(lastRoutePrompt).not.toContain('"key":"21"');
      expect(lastRoutePrompt).toContain('"text":"' + "m".repeat(2000) + '"');
      expect(lastRoutePrompt).toContain('"lastUser":"' + "u".repeat(1000) + '"');
      expect(lastRoutePrompt).toContain('"lastAssistant":"' + "a".repeat(1200) + '"');
      expect(lastRoutePrompt).toContain('"branch":"' + "b".repeat(80) + '"');
      expect(lastRoutePrompt).toContain('"prs":[1,2,3,4,5,6,7,8,9,10]');
      expect(lastRoutePrompt).toContain('"minutesSinceActivity":null');
      routeReply = '{"target":"unknown","why":"Not a member"}';
      expect((yield* service.route(routingSnapshot, "Ship it", env).pipe(Effect.flip)).stage).toBe(
        "routing",
      );
      fail = true;
      expect((yield* service.route(routingSnapshot, "Ship it", env).pipe(Effect.flip)).stage).toBe(
        "routing",
      );
      fail = false;
      routingAvailable = false;
      expect((yield* service.route(routingSnapshot, "Ship it", env).pipe(Effect.flip)).stage).toBe(
        "routing",
      );
      routingAvailable = true;
      routeReply = '{"target":"new","why":"New work"}';
      expect(
        yield* service.route({ ...routingSnapshot, members: [] }, "New task", env),
      ).toMatchObject({ target: "new" });
      routeReply = '{"target":"answer","why":"A workstream-wide question"}';
      expect(
        yield* service.route({ ...routingSnapshot, members: [] }, "Overall status?", env),
      ).toMatchObject({ target: "answer" });
      expect(lastRoutePrompt).toContain('"candidates":[]');
      // Goal lines: written once per owner-message fingerprint, kept when the model fails.
      const label = (threadId: string, covers: string) => ({
        environmentId: env,
        threadId: ThreadId.make(threadId),
        covers,
        title: "Feature",
        firstUser: "Build the feature",
        ownerMessages: ["Build the feature"],
      });
      const line = { environmentId: env, threadId: "t", goal: "Ship the feature", covers: "a" };
      expect(
        yield* rpc["mtalk.workstreams.goals"]({
          label: [label("t", "a"), label("t2", "a")],
          read: [],
        }),
      ).toEqual({ goals: [line], labeled: false });
      expect(yield* rpc["mtalk.workstreams.goals"]({ label: [label("t", "a")], read: [] })).toEqual(
        { goals: [line], labeled: true },
      );
      expect(goalPrompts).toHaveLength(1);
      goalReply = null;
      expect(
        yield* rpc["mtalk.workstreams.goals"]({
          label: [label("t", "b")],
          read: [{ environmentId: env, threadId: ThreadId.make("t3") }],
        }),
      ).toEqual({ goals: [line], labeled: false });
      expect(goalPrompts[1]).toContain('"previousGoal":"Ship the feature"');
      // "=" keeps the wording and records the new fingerprint, so the thread is not asked again.
      goalReply = '{"goals":[{"key":"1","goal":"="}]}';
      expect(yield* rpc["mtalk.workstreams.goals"]({ label: [label("t", "b")], read: [] })).toEqual(
        { goals: [{ ...line, covers: "b" }], labeled: true },
      );
      // With nothing to keep, the title stands in rather than asking again every ten minutes.
      expect(
        yield* rpc["mtalk.workstreams.goals"]({ label: [label("t3", "a")], read: [] }),
      ).toEqual({
        goals: [{ environmentId: env, threadId: "t3", goal: "Feature", covers: "a" }],
        labeled: true,
      });
      // Suggestions: proposed once per fingerprint, never applied, and not proposed again once settled.
      const loose = (threadId: string, goal: string, project = "App") => ({
        environmentId: env,
        threadId: ThreadId.make(threadId),
        goal,
        project,
      });
      const ask = (covers: string, ids: readonly string[] = []) =>
        rpc["mtalk.workstreams.suggestions"]({
          resolve: ids.map((id) => ({ id })),
          covers,
          threads: [
            loose("s1", "Fix refunds"),
            loose("s2", "Add invoices"),
            loose("s3", "Polish the feature"),
            loose("s4", "Rename a file"),
            loose("s5", "Fix a typo", "Docs"),
            loose("s6", "Add a page", "Docs"),
          ],
          existing: [{ name: "Feature", goal: "Ship it" }],
        });
      expect(yield* ask("")).toEqual({ suggestions: [], covers: "" });
      // Too few threads to group asks no model and does not start the floor.
      expect(
        yield* rpc["mtalk.workstreams.suggestions"]({
          resolve: [],
          covers: "none",
          threads: [],
          existing: [],
        }),
      ).toEqual({ suggestions: [], covers: "none" });
      expect(suggestPrompts).toHaveLength(0);
      const proposed = yield* ask("a");
      // Unknown keys are dropped, an existing name keeps its spelling and may take one thread, and a
      // new name needs two threads that no earlier group took. Leftovers gather by project.
      expect(
        proposed.suggestions.map((g) => [
          g.name,
          g.goal,
          g.source,
          g.threads.map((t) => t.threadId),
        ]),
      ).toEqual([
        ["payments", "Get paid", "model", ["s1", "s2"]],
        ["Feature", "Ship it", "model", ["s3"]],
        ["Docs", "", "project", ["s5", "s6"]],
      ]);
      expect(proposed.covers).toBe("a");
      expect(yield* ask("a")).toEqual(proposed);
      expect(suggestPrompts).toHaveLength(1);
      // Regrouping waits out a ten-minute floor, then tells the model what the owner turned down.
      const [payments, feature, docs] = proposed.suggestions;
      expect((yield* ask("b", [payments!.id])).suggestions).toEqual([feature, docs]);
      expect(suggestPrompts).toHaveLength(1);
      yield* TestClock.adjust("10 minutes");
      // The dismissed pair is gone, which frees its second thread for the group that wanted it.
      const afterDismiss = yield* ask("b");
      expect(afterDismiss.covers).toBe("b");
      expect(
        afterDismiss.suggestions.map((g) => [g.name, g.threads.map((t) => t.threadId)]),
      ).toEqual([
        ["Feature", ["s3"]],
        ["Alone", ["s4", "s2"]],
        ["Docs", ["s5", "s6"]],
      ]);
      expect(suggestPrompts[1]).toContain('Previous: [{"name":"Feature","keys":["3"]}]');
      expect(suggestPrompts[1]).toContain('Rejected: [{"name":"payments","keys":["1","2"]}]');
      // A failed run keeps the suggestions the owner is looking at.
      suggestReply = null;
      yield* TestClock.adjust("10 minutes");
      expect(yield* ask("c", [docs!.id])).toEqual({
        suggestions: afterDismiss.suggestions.slice(0, 2),
        covers: "b",
      });
      // The owner's answer holds per thread: a new effort takes one thread of a dismissed pair, a
      // dismissed project keeps its old threads apart, and leftovers are gathered by project.
      suggestReply = '{"workstreams":[{"name":"Billing","goal":"","keys":["1","2","4"]}]}';
      yield* TestClock.adjust("10 minutes");
      const regrouped = yield* ask("d");
      expect(regrouped.suggestions.map((g) => [g.name, g.threads.map((t) => t.threadId)])).toEqual([
        ["Billing", ["s1", "s4"]],
        ["App", ["s2", "s3"]],
      ]);
      // A suggestion dismissed while the model runs stays out of what that run writes.
      suggestGate = yield* Deferred.make<void>();
      yield* TestClock.adjust("10 minutes");
      const running = yield* ask("e").pipe(Effect.forkScoped);
      yield* Deferred.await(suggestEntered);
      yield* ask("", [regrouped.suggestions[0]!.id]);
      yield* Deferred.succeed(suggestGate, undefined);
      expect(
        (yield* Fiber.join(running)).suggestions.map((g) => [
          g.name,
          g.threads.map((t) => t.threadId),
        ]),
      ).toEqual([["App", ["s1", "s3"]]]);
      const ref = (threadId: string) => ({ environmentId: env, threadId: ThreadId.make(threadId) });
      const long = "A very long project title that goes past forty characters";
      const more = [
        loose("s1", "Fix refunds"),
        loose("s2", "Add invoices"),
        loose("s3", "Polish the feature"),
        loose("s4", "Rename a file"),
        loose("s5", "Fix a typo", "Docs"),
        loose("s6", "Add a page", "Docs"),
        loose("s7", "Write a guide", "Docs"),
        loose("s8", "Add an index", "Docs"),
        loose("l1", "One", long),
        loose("l2", "Two", long),
        loose("p1", "A chat", ""),
        loose("p2", "Another chat", ""),
      ];
      const askWith = (
        covers: string,
        threads: typeof more,
        resolve: Parameters<(typeof rpc)["mtalk.workstreams.suggestions"]>[0]["resolve"] = [],
      ) =>
        rpc["mtalk.workstreams.suggestions"]({
          resolve,
          covers,
          threads,
          existing: [{ name: "Feature", goal: "Ship it" }],
        }).pipe(
          Effect.map((r) => ({
            ...r,
            groups: r.suggestions.map((g) => [g.name, g.threads.map((t) => t.threadId)]),
          })),
        );
      // Another device's run rewrote the card the owner dismisses: the answer is recorded from
      // what they were shown, and those threads leave the stored suggestion of that name.
      expect(
        (yield* askWith(
          "",
          [],
          [{ id: "stale", suggested: "App", threads: [ref("s1"), ref("s2")] }],
        )).groups,
      ).toEqual([]);
      // New threads in a dismissed project are still gathered, a long project title still names
      // its group, and threads without a project are left to the model.
      const leftovers = [
        ["Docs", ["s7", "s8"]],
        ["A very long project title that goes past", ["l1", "l2"]],
      ];
      suggestReply = '{"workstreams":[]}';
      yield* TestClock.adjust("10 minutes");
      expect((yield* askWith("f", more)).groups).toEqual([["App", ["s3", "s4"]], ...leftovers]);
      // One effort spread over two entries still takes one thread of each settled grouping.
      suggestReply = JSON.stringify({
        workstreams: [
          { name: "Invoices", goal: "", keys: ["1", "3"] },
          { name: "invoices", goal: "", keys: ["2", "4"] },
        ],
      });
      yield* TestClock.adjust("10 minutes");
      expect((yield* askWith("g", more)).groups).toEqual([
        ["Invoices", ["s1", "s3"]],
        ...leftovers,
      ]);
      // Accepted under another name, a grouping is settled under the suggested name too.
      suggestReply = '{"workstreams":[{"name":"feature","goal":"","keys":["3"]}]}';
      yield* TestClock.adjust("10 minutes");
      const joined = yield* askWith("h", more);
      expect(joined.groups).toEqual([["Feature", ["s3"]], ...leftovers]);
      yield* askWith("", [], [{ id: joined.suggestions[0]!.id, name: "Ledger" }]);
      yield* TestClock.adjust("10 minutes");
      expect((yield* askWith("i", more)).groups).toEqual([["App", ["s3", "s4"]], ...leftovers]);
      // A run cut short still starts the floor, so reconnecting does not buy another model call.
      suggestGate = yield* Deferred.make<void>();
      suggestEntered = yield* Deferred.make<void>();
      yield* TestClock.adjust("10 minutes");
      const cut = yield* askWith("j", more).pipe(Effect.forkScoped);
      yield* Deferred.await(suggestEntered);
      yield* Fiber.interrupt(cut);
      suggestGate = undefined;
      const ran = suggestPrompts.length;
      yield* askWith("j", more);
      expect(suggestPrompts).toHaveLength(ran);
      // Fifty-one answers later, the first dismissals still hold.
      const filler = (i: number) => ({
        id: `filler-${i}`,
        suggested: `Filler ${i}`,
        threads: [ref(`filler-${i}`)],
      });
      yield* askWith(
        "",
        [],
        Array.from({ length: 50 }, (_, i) => filler(i)),
      );
      yield* askWith("", [], [filler(50)]);
      suggestReply = '{"workstreams":[]}';
      yield* TestClock.adjust("10 minutes");
      expect((yield* askWith("k", more)).groups).toEqual([["App", ["s3", "s4"]], ...leftovers]);
      // Build: the plan names real threads only, keeps an existing name's spelling and caps new
      // threads; nothing is stored or applied, and a failed model gives no plan.
      const request = {
        text: "Gather the feature work and write a guide",
        threads: [
          { ...loose("b1", "Fix refunds"), workstream: "Billing" },
          loose("b2", "Polish the feature"),
        ],
        existing: [{ name: "Feature", goal: "Ship it" }],
      };
      const built = yield* rpc["mtalk.workstreams.build"](request);
      expect(built.plan).toEqual({
        name: "Feature",
        goal: "Ship the feature",
        threads: [{ environmentId: env, threadId: "b2" }],
        start: [
          { title: "Write the guide", prompt: "Write the guide." },
          ...Array.from({ length: 4 }, (_, i) => ({ title: `T${i}`, prompt: `P${i}` })),
        ],
      });
      expect(buildPrompts[0]).toContain('"workstream":"Billing"');
      buildReply = null;
      expect(yield* rpc["mtalk.workstreams.build"](request)).toEqual({ plan: null });
      // A name no workstream may have, or a plan that gathers and starts nothing, is no plan.
      buildReply = '{"name":"ungrouped","goal":"x","keys":["2"],"start":[]}';
      expect(yield* rpc["mtalk.workstreams.build"](request)).toEqual({ plan: null });
      buildReply =
        '{"name":"Feature","goal":"x","keys":["9"],"start":[{"title":"t","prompt":" "}]}';
      expect(yield* rpc["mtalk.workstreams.build"](request)).toEqual({ plan: null });
      // Creating from a plan keeps its goal for a workstream that has none; other snapshots do not.
      const made = { name: "Built", goal: " Ship the built thing ", members: [] };
      const builtGoal = rpc["mtalk.workstreams.brief.read"]({ name: "Built" }).pipe(
        Effect.map((r) => r.goal),
      );
      yield* rpc["mtalk.workstreams.snapshot"](made);
      expect(yield* builtGoal).toBeNull();
      yield* rpc["mtalk.workstreams.snapshot"]({ ...made, adoptGoal: true });
      expect(yield* builtGoal).toBe("Ship the built thing");
      yield* rpc["mtalk.workstreams.snapshot"]({ ...made, goal: "Another", adoptGoal: true });
      expect(yield* builtGoal).toBe("Ship the built thing");
      // Automatic placement adds threads to it without rewording the goal it already has.
      // When a workstream has both a durable goal and a narrower brief, placement sends the durable goal
      // plus any stored goal line and up to 240 chars of user text.
      yield* rpc["mtalk.workstreams.brief.write"]({ ...input, name: "Built", refresh: true });
      const longFirst = `${"a".repeat(120)} marker-past-80`;
      goalReply = '{"goals":[{"key":"1","goal":"Label the current machine"}]}';
      yield* service.goals({
        label: [
          {
            environmentId: env,
            threadId: ThreadId.make("built-1"),
            covers: "c1",
            title: "built-1",
            firstUser: longFirst,
            ownerMessages: [longFirst],
          },
        ],
        read: [],
      });
      placementReply = '{"workstreams":[{"name":"Built","goal":"Reworded","keys":["1"]}]}';
      yield* TestClock.adjust("1 hour");
      const added = yield* service.place({
        threads: [makeThread("built-1"), { ...makeThread("built-anchor"), tags: ["ws:Built"] }],
        digests: [
          {
            environmentId: env,
            threadId: ThreadId.make("built-1"),
            title: "built-1",
            messageCount: 2,
            latestMessageId: "m1",
            firstUser: longFirst,
            lastUser: longFirst,
            ownerMessages: [longFirst],
            lastAssistant: "",
            finished: true,
          },
        ],
        accounts: [],
      });
      expect(added.placements.map((p) => [p.threadId, p.name])).toEqual([["built-1", "Built"]]);
      expect(yield* builtGoal).toBe("Ship the built thing");
      expect(lastPlacementPrompt).toContain("Ship the built thing");
      expect(lastPlacementPrompt).not.toContain('"goal":"Ship it"');
      expect(lastPlacementPrompt).toContain("marker-past-80");
      expect(lastPlacementPrompt).toContain('"goal":"Label the current machine"');
      // A workstream with a brief already says what it is for.
      yield* rpc["mtalk.workstreams.brief.write"]({ ...input, name: "Briefed", refresh: true });
      const briefed = rpc["mtalk.workstreams.brief.read"]({ name: "Briefed" });
      expect(yield* briefed).toMatchObject({ brief: { goal: "Ship it" }, goal: null });
      yield* rpc["mtalk.workstreams.snapshot"]({ ...made, name: "Briefed", adoptGoal: true });
      expect((yield* briefed).goal).toBeNull();
      for (const failure of [
        { detail: "HTTP 429" },
        { detail: "Antigravity text generation failed.", cause: new Error("HTTP 429") },
        {
          detail: "Antigravity text generation failed.",
          cause: new Error("Request failed", { cause: { code: "RESOURCE_EXHAUSTED" } }),
        },
      ]) {
        generationError = new TextGenerationError({
          operation: "generateWorkstreamJson",
          ...failure,
        });
        yield* service.route(routingSnapshot, "Ship it", env).pipe(Effect.flip);
        generationError = undefined;
        yield* TestClock.adjust("299 seconds");
        expect(yield* service.status()).toMatchObject({
          state: "paused",
          unavailableUntil: expect.any(String),
        });
        yield* service.route(routingSnapshot, "Ship it", env).pipe(Effect.flip);
        yield* TestClock.adjust("1 second");
        expect((yield* service.status()).state).toBe("ready");
      }
      stall = true;
      const routing = yield* service
        .route(routingSnapshot, "Ship it", env)
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(routeEntered);
      yield* TestClock.adjust("15 seconds");
      expect(yield* Fiber.join(routing)).toMatchObject({ stage: "routing" });
    }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect(
  "resolves default branches only for requested projects and caches each project for one hour",
  () =>
    Effect.gen(function* () {
      const projectStore = yield* Projects.make;
      for (const id of ["requested", "unrequested"]) {
        const projectId = ProjectId.make(id);
        yield* projectStore.apply({
          sequence: 1,
          eventId: EventId.make(`project-${id}`),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: "2026-12-07T12:00:00Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId,
            title: id,
            workspaceRoot: `/private/tmp/${id}`,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-12-07T12:00:00Z",
            updatedAt: "2026-12-07T12:00:00Z",
          },
        });
        yield* createEvidenceThread(id, projectId);
      }
      const resolved: string[] = [];
      let branchFailure = false;
      const source = {
        discover: Effect.succeed([]),
        resolve: ({ cwd }: { cwd: string }) =>
          Effect.sync(() => {
            resolved.push(cwd);
            return {
              getDefaultBranch: () =>
                branchFailure
                  ? Effect.fail(new WorkstreamError({ stage: "lookup", cause: "test failure" }))
                  : Effect.succeed("main"),
            };
          }),
      } as unknown as SourceControl.SourceControlProviderRegistry["Service"];
      const service = yield* Organizer.make.pipe(
        Effect.provideService(
          ProviderRegistry.ProviderInstanceRegistry,
          {} as ProviderRegistry.ProviderInstanceRegistry["Service"],
        ),
        Effect.provideService(
          TextGeneration.TextGeneration,
          {} as TextGeneration.TextGeneration["Service"],
        ),
        Effect.provideService(SourceControl.SourceControlProviderRegistry, source),
        Effect.provideService(Projects.ProjectStoreV2, projectStore),
        Effect.provideService(Identity.ServerEnvironment, {
          getDescriptor: Effect.succeed({ environmentId: env }),
        } as Identity.ServerEnvironment["Service"]),
        Effect.provide(
          Layer.mergeAll(
            Settings.layerTest(),
            Config.layerTest("/private/tmp", { prefix: "mtalk-workstreams-branches-test-" }),
          ),
        ),
      );
      expect(yield* service.evidence([])).toEqual([]);
      expect(resolved).toEqual([]);
      const input = [ThreadId.make("requested")];
      const results = yield* Effect.all([service.evidence(input), service.evidence(input)], {
        concurrency: "unbounded",
      });
      expect(results[0]?.[0]?.defaultBranch).toBe("main");
      expect(resolved).toEqual(["/private/tmp/requested"]);
      yield* TestClock.adjust("59 minutes");
      yield* service.evidence(input);
      expect(resolved).toHaveLength(1);
      yield* TestClock.adjust("1 minute");
      yield* service.evidence(input);
      expect(resolved).toEqual(["/private/tmp/requested", "/private/tmp/requested"]);
      const failedInput = [ThreadId.make("unrequested")];
      branchFailure = true;
      expect((yield* service.evidence(failedInput))[0]?.defaultBranch).toBeNull();
      branchFailure = false;
      yield* TestClock.adjust("2 minutes");
      expect((yield* service.evidence(failedInput))[0]?.defaultBranch).toBe("main");
    }).pipe(Effect.scoped, Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(base)))),
);

it.effect("migrates legacy timestamp-zero goals out of briefs", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({
      directory: "/private/tmp",
      prefix: "mtalk-workstreams-stub-test-",
    });
    yield* Effect.sync(() => {
      const path = `${dir}/workstreams.sqlite`;
      const old = new WorkstreamDb(path);
      old.saveBrief(
        decodeBrief({
          name: "Feature",
          goal: "Stub goal",
          where: "",
          nextStep: "",
          replies: [],
          model: "Luna",
          writtenAt: 0,
          activity,
        }),
      );
      old.close();
      const current = new WorkstreamDb(path);
      try {
        expect(current.brief("Feature")).toBeNull();
        expect(current.goal("Feature")).toBe("Stub goal");
        expect(current.claim("Feature", "first", now, activity)).toBe(true);
      } finally {
        current.close();
      }
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
