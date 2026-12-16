import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    yield* TestClock.setTime(startMs);
    const startAt = DateTime.makeUnsafe(startMs);
    const queries = yield* Queue.unbounded<number>();
    const settings = {
      autoResumeLimitedThreads: true,
      snoozeLimitedThreads: false,
    };

    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "usage-limit-recovery-worker" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer, runEffectWorker: false, settings },
    );
    const observedProjectionStore = Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        return ProjectionStore.ProjectionStoreV2.of({
          ...store,
          getLimitRecoveryCandidates: (now) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
              Effect.andThen(store.getLimitRecoveryCandidates(now)),
            ),
        });
      }),
    ).pipe(Layer.provide(baseRuntime));

    const workerDeps = Layer.mergeAll(
      baseRuntime,
      observedProjectionStore,
      Scheduler.layer,
      ServerSettings.layerTest(settings),
    );

    const threadId = ThreadId.make("thread:limit-recovery-idle-sweep");
    const armedRunId = RunId.make("run:limit-recovery-armed");
    const failedRunId = RunId.make("run:limit-recovery-failed");

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      // Seed one armed thread whose resetAt is 60s ahead so SQLite reports a 60s wake time.
      const thread = makeThread(threadId, startAt, {
        limitRecovery: {
          runId: armedRunId,
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 60_000)),
          autoResume: true,
        },
      });
      yield* sink.write({
        events: [
          threadCreatedEvent("event:limit-sweep:thread", thread, startAt),
          runEvent(
            "event:limit-sweep:armed-run",
            "run.created",
            makeRun(threadId, armedRunId, startAt, {
              status: "completed",
              completedAt: startAt,
            }),
            startAt,
          ),
        ],
      });

      yield* Layer.build(UsageLimitRecoveryWorker.layer);

      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);

      const streamingEvent: OrchestrationV2DomainEvent = turnItemUpdatedEvent(
        "event:limit-sweep:assistant-delta",
        {
          id: TurnItemId.make("item:limit-sweep:assistant"),
          threadId,
          runId: armedRunId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: null,
          startedAt: DateTime.makeUnsafe(startMs + 60_000),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(startMs + 60_000),
          type: "assistant_message",
          messageId: MessageId.make("message:limit-sweep:assistant"),
          text: "working",
          streaming: true,
        },
        DateTime.makeUnsafe(startMs + 60_000),
      );
      yield* sink.write({ events: [streamingEvent] });
      yield* TestClock.adjust("30 seconds");

      const failedAt = DateTime.makeUnsafe(startMs + 90_000);
      yield* sink.write({
        events: [
          runEvent(
            "event:limit-sweep:failed-run",
            "run.updated",
            makeRun(threadId, failedRunId, failedAt, {
              ordinal: 2,
              status: "failed",
              completedAt: failedAt,
            }),
            failedAt,
          ),
        ],
      });
      yield* TestClock.adjust("5 seconds");
      // A streaming item does not wake the worker; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(workerDeps));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

const failedOverloadThread = (
  resetAt: string,
  referenceNowMs = nowMs,
): ProjectionStore.ProjectionLimitRecoveryCandidate => {
  const failedAt = DateTime.makeUnsafe(referenceNowMs - HOUR_MS);
  return {
    id: ThreadId.make("thread:overload"),
    status: "failed",
    lastErrorClass: "provider_error",
    providerRecoveryAt: resetAt,
    providerRecoveryKind: "provider_overload",
    latestRunId: RunId.make("run:overload"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it("moves an overdue overload retry to the next allowed window", () => {
    const daytimeNowMs = Date.parse("2026-10-19T13:00:00");
    const thread = failedOverloadThread(
      DateTime.formatIso(DateTime.makeUnsafe(daytimeNowMs - 30 * 60_000)),
      daytimeNowMs,
    );
    const arm = limitRecoveryCommand(thread, false, daytimeNowMs, false, true, {
      start: "22:00",
      end: "07:00",
    });
    assert.equal(arm?.type, "thread.metadata.update");
    assert.isTrue(
      arm?.type === "thread.metadata.update" &&
        Date.parse(arm.limitRecovery!.resetAt) > daytimeNowMs,
    );
  });

  it("does not arm overload recovery from the usage-limit snooze setting", () => {
    const thread = failedOverloadThread(DateTime.formatIso(DateTime.makeUnsafe(nowMs + HOUR_MS)));
    assert.isNull(
      limitRecoveryCommand(thread, false, nowMs, true, false, {
        start: "22:00",
        end: "07:00",
      }),
    );
  });

  it("disarms an overload retry whose scheduled window is more than a day overdue", () => {
    const scheduledAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 25 * HOUR_MS));
    const thread = {
      ...failedOverloadThread(DateTime.formatIso(DateTime.makeUnsafe(nowMs - 2 * HOUR_MS))),
      latestRunCompletedAt: DateTime.makeUnsafe(nowMs - 3 * HOUR_MS),
      limitRecovery: {
        runId: RunId.make("run:overload"),
        resetAt: scheduledAt,
        kind: "provider_overload" as const,
        autoResume: true,
        requestId: CommandId.make("limit-arm:old"),
      },
    };
    const command = limitRecoveryCommand(thread, false, nowMs, false, true, {
      start: "22:00",
      end: "07:00",
    });
    assert.equal(command?.type, "thread.metadata.update");
    assert.isTrue(
      command?.type === "thread.metadata.update" && command.limitRecovery?.autoResume === false,
    );
    const cancelled = {
      ...thread,
      limitRecovery: {
        ...thread.limitRecovery,
        autoResume: false,
        requestId: CommandId.make("limit-stale:test"),
      },
    };
    assert.isNull(
      limitRecoveryCommand(cancelled, false, nowMs, false, true, {
        start: "22:00",
        end: "07:00",
      }),
    );
  });

  it.effect.each([
    { cancel: "after its limit", cancelStatus: "failed", resumed: false },
    { cancel: "as its limit lands", cancelStatus: "cancel_requested", resumed: false },
    { cancel: "never", cancelStatus: null, resumed: true },
  ] as const)(
    "a delegated child whose task is cancelled $cancel resumes at the reset: $resumed",
    ({ cancel, cancelStatus, resumed }) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const modelSelection = { instanceId, model: "claude-test" };
        const cwd = yield* checkpointWorkspace("task-cancel-usage-limit");
        let limitInFlight: Effect.Effect<void> = Effect.void;
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver,
          model: modelSelection.model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
          onInterrupt: () => Effect.suspend(() => limitInFlight),
        });
        const sweeps = new Map<string, Effect.Effect<void>>();
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-task-cancel-usage-limit-",
          name: "task-cancel-usage-limit",
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
          settings: { autoResumeLimitedThreads: true },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:task-cancel-limit"),
            "Task Cancel Limit",
          ),
        });
        const layerTest = Layer.merge(
          OrchestratorMcpService.layer,
          UsageLimitRecoveryWorker.layer.pipe(
            Layer.provide(
              Layer.succeed(Scheduler.Scheduler, {
                register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                  Effect.gen(function* () {
                    const context = yield* Effect.context<R>();
                    sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                  }),
              }),
            ),
          ),
        ).pipe(Layer.provideMerge(base));

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const parentThreadId = ThreadId.make("thread:task-cancel-limit-parent");
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
          const turnRunning = () =>
            watch(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-parent"),
            threadId: parentThreadId,
            projectId: ProjectId.make("project:task-cancel-limit"),
            title: "Parent",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const parentRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent"),
            text: "Delegate a review",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(parentRunning);
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
          const childRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Review the change",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const childThreadId = task.childThreadId!;
          const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
          const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
            .providerTurns[0]!;
          const sweep = Effect.andThen(
            Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
            worker.drain(),
          );
          const scope: McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:task-cancel-limit"),
            requestNamespace: "provider-session:task-cancel-limit",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "provider-session:task-cancel-limit",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };
          const cancelTask = Effect.gen(function* () {
            const result = yield* service.cancelTask(scope, {
              taskId: task.id,
              clientRequestId: "cancel-task",
            });
            yield* worker.drain();
            return result.status;
          });
          const now = yield* DateTime.now;
          const childFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === child.turn.runId &&
              event.payload.status === "failed",
          );
          const hitLimit = Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...childTurn, status: "failed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: childTurn.providerThreadId,
                providerTurnId: childTurn.id,
                runOrdinal: child.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  message: "Claude usage limit reached.",
                  code: null,
                  retryable: null,
                  resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
                },
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(child.events, event),
            { discard: true },
          );
          let cancelled: string | null = null;
          if (cancel === "as its limit lands") {
            limitInFlight = hitLimit;
            cancelled = yield* cancelTask;
          } else {
            yield* hitLimit;
          }
          yield* Fiber.join(childFailed);
          yield* worker.drain();
          yield* sweep;
          if (cancel === "after its limit") cancelled = yield* cancelTask;
          assert.equal(cancelled, cancelStatus);
          yield* TestClock.adjust("1 minute");
          yield* sweep;
          const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
          assert.deepEqual(
            childAfter.messages.flatMap((message) =>
              message.role === "user" ? [message.text] : [],
            ),
            resumed ? ["Review the change", "Continue where you left off."] : ["Review the change"],
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "auto-switches a failed top-level Codex thread through the real Orchestrator and excludes delegated/sideChat/workflow/stale threads in SQL",
    () =>
      Effect.gen(function* () {
        const startMs = Date.parse("2026-12-16T20:00:00.000Z");
        yield* TestClock.setTime(startMs);
        const failedAt = DateTime.makeUnsafe(startMs - 5_000);
        const staleAt = DateTime.makeUnsafe(startMs - 16 * 60 * 1000);
        const sweeps = new Map<string, Effect.Effect<void>>();
        const settings = {
          autoResumeLimitedThreads: false,
          snoozeLimitedThreads: false,
          autoRetryOverloadedThreads: false,
          autoFallbackOverloadedThreads: true,
        };
        const cwd = yield* checkpointWorkspace("usage-limit-recovery-auto-fallback");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const codexAdapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          model: "gpt-6.3-astra",
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
        });
        const claudeAdapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          model: "claude-opus-5-5",
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
        });
        const databaseLayer = SqlitePersistence.layerMemory;
        const baseRuntime = ProviderReplayHarness.layerWithRegistry(
          { name: "usage-limit-recovery-auto-fallback" },
          ProviderAdapterRegistry.layerFromAdapters([codexAdapter, claudeAdapter]),
          { databaseLayer, runEffectWorker: false, settings },
        );
        const mockProviders = Layer.succeed(ProviderRegistry.ProviderRegistry, {
          streamChanges: Stream.empty,
          getProviders: Effect.succeed([
            {
              instanceId: ProviderInstanceId.make("codex"),
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              installed: true,
              version: "1.0.0",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-12-16T20:00:00.000Z",
              models: [
                {
                  slug: "gpt-6.3-astra",
                  name: "GPT 6.3 Astra",
                  isCustom: false,
                  capabilities: null,
                },
              ],
              slashCommands: [],
              skills: [],
            },
            {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              installed: true,
              version: "1.0.0",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-12-16T20:00:00.000Z",
              models: [
                {
                  slug: "claude-opus-5-5",
                  name: "Claude Opus 5.5",
                  isCustom: false,
                  capabilities: null,
                },
              ],
              slashCommands: [],
              skills: [],
            },
          ]),
        } as unknown as ProviderRegistry.ProviderRegistry["Service"]);
        const schedulerLayer = Layer.succeed(Scheduler.Scheduler, {
          register: <E, R>(name: string, effect: Effect.Effect<void, E, R>) =>
            Effect.context<R>().pipe(
              Effect.andThen((context) =>
                Effect.sync(() => {
                  sweeps.set(name, effect.pipe(Effect.provideContext(context), Effect.orDie));
                }),
              ),
            ),
        } as Scheduler.Scheduler["Service"]);
        const workerDeps = Layer.mergeAll(
          baseRuntime,
          mockProviders,
          schedulerLayer,
          ServerSettings.layerTest(settings),
        );
        const topThreadId = ThreadId.make("thread:top-level-overload");
        const childThreadId = ThreadId.make("thread:delegated-overload");
        const remoteChildId = ThreadId.make("thread:remote-delegated-overload");
        const sideChatId = ThreadId.make("thread:side-chat-overload");
        const workflowId = ThreadId.make("thread:workflow-overload");
        const snoozedThreadId = ThreadId.make("thread:snoozed-overload");
        const staleThreadId = ThreadId.make("thread:stale-overload");
        const topRunId = RunId.make("run:top-overload-1");
        const projectId = ProjectId.make("project:fallback-worker");

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const codexId = ProviderInstanceId.make("codex");
          const modelSelection = {
            instanceId: codexId,
            model: "gpt-6.3-astra",
            options: [{ id: "reasoningEffort", value: "xhigh" }],
          };
          const seedFailed = (
            id: ThreadId,
            runId: RunId,
            at: DateTime.Utc,
            overrides: Parameters<typeof makeThread>[2] = {},
          ) => {
            const thread = makeThread(id, at, {
              projectId,
              providerInstanceId: codexId,
              modelSelection,
              ...overrides,
            });
            const run = makeRun(id, runId, at, {
              providerInstanceId: codexId,
              modelSelection,
              status: "failed",
              completedAt: at,
            });
            return [
              threadCreatedEvent(`event:fb:${id}:thread`, thread, at),
              runEvent(`event:fb:${id}:run`, "run.created", run, at),
              turnItemUpdatedEvent(
                `event:fb:${id}:err`,
                {
                  id: TurnItemId.make(`item:${id}:err`),
                  threadId: id,
                  runId,
                  nodeId: run.rootNodeId,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  type: "error",
                  status: "failed",
                  title: null,
                  ordinal: 1,
                  startedAt: at,
                  completedAt: at,
                  updatedAt: at,
                  failure: {
                    class: "usage_limit",
                    code: "usage_limit_reached",
                    message: "Out of usage.",
                    retryable: false,
                  },
                },
                at,
              ),
            ];
          };
          yield* sink.write({
            events: [
              ...seedFailed(topThreadId, topRunId, failedAt),
              ...seedFailed(childThreadId, RunId.make("run:child-1"), failedAt, {
                lineage: {
                  parentThreadId: topThreadId,
                  rootThreadId: topThreadId,
                  relationshipToParent: "subagent",
                },
              }),
              ...seedFailed(remoteChildId, RunId.make("run:remote-1"), failedAt, {
                delegatedFrom: {
                  environmentId: EnvironmentId.make("env:remote"),
                  threadId: ThreadId.make("thread:remote-parent"),
                  title: "Remote parent",
                },
              }),
              ...seedFailed(sideChatId, RunId.make("run:side-1"), failedAt, {
                lineage: {
                  parentThreadId: topThreadId,
                  rootThreadId: topThreadId,
                  relationshipToParent: "fork",
                  sideChat: true,
                },
              }),
              ...seedFailed(workflowId, RunId.make("run:wf-1"), failedAt, {
                lineage: {
                  parentThreadId: null,
                  rootThreadId: workflowId,
                  relationshipToParent: null,
                  workflowStep: true,
                },
              }),
              ...seedFailed(snoozedThreadId, RunId.make("run:snoozed-1"), failedAt, {
                snoozedUntil: DateTime.makeUnsafe(startMs + 30 * 60 * 1000),
              }),
              ...seedFailed(staleThreadId, RunId.make("run:stale-1"), staleAt),
            ],
          });

          // SQL layer must return ONLY the fresh top-level thread.
          const sqlCandidates = yield* projections.getLimitRecoveryCandidates({
            now: DateTime.makeUnsafe(startMs),
            autoResume: false,
            snooze: false,
            autoFallback: true,
          });
          assert.deepEqual(
            sqlCandidates.map((c) => c.id),
            [topThreadId],
          );

          // Real Orchestrator dispatch must accept providerFallbackOfRunId and create a new run on Opus 5.5.
          const sweep = sweeps.get("usage-limit-recovery");
          assert.isDefined(sweep);
          yield* sweep;
          const after = yield* orchestrator.getThreadProjection(topThreadId);
          assert.lengthOf(after.runs, 2);
          const fallbackRun = after.runs.find((run) => run.id !== topRunId);
          assert.isDefined(fallbackRun);
          assert.equal(fallbackRun.providerFallbackOfRunId, topRunId);
          assert.equal(fallbackRun.providerInstanceId, ProviderInstanceId.make("claudeAgent"));
          assert.equal(fallbackRun.modelSelection.model, "claude-opus-5-5");

          // A thread with a held queued run must NOT be blocked from normal usage-limit arming.
          const queuedThreadId = ThreadId.make("thread:queued-followup-limit");
          const queuedFailedRunId = RunId.make("run:queued-failed-1");
          const queuedFollowupRunId = RunId.make("run:queued-followup-2");
          const futureResetIso = DateTime.formatIso(DateTime.makeUnsafe(startMs + 60 * 60 * 1000));
          const queuedThread = makeThread(queuedThreadId, failedAt, {
            projectId,
            providerInstanceId: codexId,
            modelSelection,
          });
          const queuedFailedRun = makeRun(queuedThreadId, queuedFailedRunId, failedAt, {
            providerInstanceId: codexId,
            modelSelection,
            status: "failed",
            completedAt: failedAt,
          });
          const queuedFollowupRun = makeRun(queuedThreadId, queuedFollowupRunId, failedAt, {
            ordinal: 2,
            providerInstanceId: codexId,
            modelSelection,
            status: "queued",
            queueHeld: true,
            startedAt: null,
            completedAt: null,
          });
          yield* sink.write({
            events: [
              threadCreatedEvent("event:fb:queued:thread", queuedThread, failedAt),
              runEvent("event:fb:queued:run1", "run.created", queuedFailedRun, failedAt),
              runEvent("event:fb:queued:run2", "run.created", queuedFollowupRun, failedAt),
              turnItemUpdatedEvent(
                "event:fb:queued:err",
                {
                  id: TurnItemId.make("item:queued:err"),
                  threadId: queuedThreadId,
                  runId: queuedFailedRunId,
                  nodeId: queuedFailedRun.rootNodeId,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  type: "error",
                  status: "failed",
                  title: null,
                  ordinal: 1,
                  startedAt: failedAt,
                  completedAt: failedAt,
                  updatedAt: failedAt,
                  failure: {
                    class: "usage_limit",
                    code: "usage_limit_reached",
                    message: "Out of usage.",
                    retryable: false,
                    resetAt: futureResetIso,
                  },
                },
                failedAt,
              ),
            ],
          });
          // Direct fallback dispatch against a thread with a queued run must fail with OrchestratorDispatchError.
          const rejected = yield* orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("provider-fallback:queued-test"),
              messageId: MessageId.make("provider-fallback:queued-test"),
              threadId: queuedThreadId,
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: "claude-opus-5-5",
              },
              providerFallbackOfRunId: queuedFailedRunId,
              text: "Switched model.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(Effect.flip);
          assert.equal(rejected._tag, "OrchestratorDispatchError");

          // Enabling auto-resume still arms limitRecovery for the thread with a held queued run.
          const serverSettings = yield* ServerSettings.ServerSettingsService;
          yield* serverSettings.updateSettings({ autoResumeLimitedThreads: true });
          yield* sweep;
          const queuedAfter = yield* orchestrator.getThreadProjection(queuedThreadId);
          assert.equal(queuedAfter.thread.limitRecovery?.autoResume, true);
          assert.equal(queuedAfter.thread.limitRecovery?.runId, queuedFailedRunId);
        }).pipe(
          Effect.provide(
            Layer.merge(workerDeps, UsageLimitRecoveryWorker.layer.pipe(Layer.provide(workerDeps))),
          ),
        );
      }),
  );
});
