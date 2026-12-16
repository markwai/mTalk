import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2PlanArtifact,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { UsageLimitResetFallback } from "../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const threadId = ThreadId.make("thread:ingest-plan");
const instanceId = ProviderInstanceId.make("acp");
const originRunId = RunId.make("run:ingest-plan:origin");
const laterRunId = RunId.make("run:ingest-plan:later");

const plan: OrchestrationV2PlanArtifact = {
  id: PlanId.make("plan:ingest-plan"),
  threadId,
  runId: originRunId,
  nodeId: NodeId.make("node:ingest-plan"),
  status: "active",
  kind: "todo_list",
  steps: [{ id: "1", text: "Count to three", status: "running" }],
};

const makeLayer = (
  registry: Layer.Layer<ProviderInstanceRegistry.ProviderInstanceRegistry> = ProviderInstanceRegistry.layerEmpty,
) => {
  const database = SqlitePersistence.layerMemory;
  const stores = Layer.merge(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provide(database));
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingest-plan-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return ProviderEventIngestor.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        stores,
        EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database))),
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        registry,
      ).pipe(Layer.provideMerge(git)),
    ),
  );
};
const layer = makeLayer();

const reportedBy = (runId: RunId) =>
  Effect.gen(function* () {
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const [event] = yield* ingestor.normalize({
      providerSessionId: ProviderSessionId.make("provider-session:ingest-plan"),
      providerInstanceId: instanceId,
      threadId,
      runId,
      event: { type: "plan.updated", driver: ProviderDriverKind.make("acp"), plan },
    });
    assert(event?.type === "plan.updated" && event.payload.kind === "todo_list");
    assert.equal(event.payload.runId, originRunId);
    return event.payload.reportedByRunId;
  });

const createThread = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:ingest-plan"),
          title: "Plan",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          branchPullRequest: null,
          activeOrderKey: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
    ],
  });
});

describe("ProviderEventIngestor plan updates", () => {
  it.effect("records the run that reported each todo list update", () =>
    Effect.gen(function* () {
      yield* createThread;
      assert.equal(yield* reportedBy(laterRunId), laterRunId);
      assert.equal(yield* reportedBy(originRunId), originRunId);
    }).pipe(Effect.provide(layer)),
  );
});

const driver = ProviderDriverKind.make("acp");
const providerSessionId = ProviderSessionId.make("provider-session:ingest-plan");

const failedTerminal = Effect.fnUntraced(function* (
  nativeTurnId: string,
  failure: Parameters<typeof makeProviderFailure>[0],
  runId?: RunId,
) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
  const stored = yield* ingestor.ingestNormalized({
    providerSessionId,
    providerInstanceId: instanceId,
    threadId,
    ...(runId === undefined ? {} : { runId }),
    event: {
      type: "turn.terminal",
      driver,
      providerThreadId: idAllocator.derive.providerThread({ driver, nativeThreadId: "limited" }),
      providerTurnId: idAllocator.derive.providerTurn({ driver, nativeTurnId }),
      runOrdinal: 1,
      failureItemOrdinal: 1,
      status: "failed",
      failure: makeProviderFailure(failure),
      threadDisposition: "reusable",
    },
  });
  const event = stored.at(-1)?.event;
  return event?.type === "turn-item.updated" && event.payload.type === "error"
    ? event.payload.failure.resetAt
    : "missing";
});

describe("ProviderEventIngestor usage limits", () => {
  it.effect("takes a hub's reset for an unreset usage_limit, then refreshes the snapshot", () => {
    const lookups: ProviderInstanceId[] = [];
    const hubLookups: Array<[string, string, string | null]> = [];
    return Effect.gen(function* () {
      const refreshed = yield* Deferred.make<void>();
      const instance = {
        instanceId,
        driverKind: driver,
        snapshot: {
          getSnapshot: Effect.succeed({
            auth: { status: "authenticated", endpoint: "http://hub.test:8317" },
          }),
          refreshUsage: () => Deferred.succeed(refreshed, undefined).pipe(Effect.asVoid),
        },
      } as unknown as ProviderInstance;
      const registry = Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (id) =>
          Effect.sync(() => {
            lookups.push(id);
            return id === instanceId ? instance : undefined;
          }),
        listInstances: Effect.succeed([instance]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      });
      yield* Effect.gen(function* () {
        yield* createThread;
        const failure = { message: "Provider rejected turn." };
        assert.equal(
          yield* failedTerminal("validation", { ...failure, class: "validation_error" }),
          null,
        );
        assert.deepEqual(lookups, []);
        assert.equal(
          yield* failedTerminal("limited", { ...failure, class: "usage_limit" }),
          "2026-11-13T18:00:00.000Z",
        );
        assert.deepEqual(hubLookups, [["acp", "http://hub.test:8317", "test"]]);
        yield* Deferred.await(refreshed);
        assert.deepEqual(lookups, [instanceId, instanceId]);
      }).pipe(Effect.provide(makeLayer(registry)));
    }).pipe(
      Effect.provideService(UsageLimitResetFallback, {
        resetAt: (driverKind, endpoint, model) =>
          Effect.sync(() => {
            hubLookups.push([driverKind, endpoint, model]);
            return "2026-11-13T18:00:00.000Z";
          }),
        autoResume: Effect.succeed(false),
      }),
    );
  });

  it.effect("backs off a usage limit with no reset by consecutive limited resumes", () => {
    let autoResume = true;
    let terminals = 0;
    return Effect.gen(function* () {
      yield* createThread;
      const now = yield* DateTime.now;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      // Run 1 is the user's send; each later run is the auto-resume of the one before it.
      const runIds = [1, 2, 3, 4, 5].map((ordinal) => RunId.make(`run:limited:${ordinal}`));
      yield* eventSink.write({
        events: yield* Effect.forEach(runIds, (id, index) =>
          Effect.gen(function* () {
            const event: OrchestrationV2DomainEvent = {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "run.created",
              threadId,
              occurredAt: now,
              payload: {
                id,
                threadId,
                ordinal: index + 1,
                providerInstanceId: instanceId,
                modelSelection: { instanceId, model: "test" },
                providerThreadId: idAllocator.derive.providerThread({
                  driver,
                  nativeThreadId: "limited",
                }),
                userMessageId: MessageId.make(`message:limited:${index + 1}`),
                rootNodeId: null,
                activeAttemptId: null,
                status: "failed",
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                checkpointId: null,
                contextHandoffId: null,
                ...(index === 0 ? {} : { usageLimitContinuationOfRunId: runIds[index - 1]! }),
              },
            };
            return event;
          }),
        ),
      });
      const terminal = (runId: RunId, failure: Parameters<typeof makeProviderFailure>[0]) =>
        failedTerminal(`${runId}:${(terminals += 1)}`, failure, runId);
      const after = (minutes: number) => DateTime.formatIso(DateTime.add(now, { minutes }));
      const limited = { class: "usage_limit", message: "Limited." } as const;
      const waits = yield* Effect.forEach(runIds, (runId) => terminal(runId, limited));
      assert.deepEqual(waits, [after(5), after(15), after(30), after(60), after(60)]);
      // A reported reset and a failure that is not a usage limit are left as they came.
      assert.equal(yield* terminal(runIds[0]!, { ...limited, resetAt: after(90) }), after(90));
      assert.equal(
        yield* terminal(runIds[0]!, { class: "provider_error", message: "Failed." }),
        null,
      );
      // Only a person can raise a ChatGPT sharing cap.
      for (const code of [CHATGPT_USAGE_LIMIT_CODE, CHATGPT_WORKSPACE_USAGE_LIMIT_CODE]) {
        assert.equal(yield* terminal(runIds[0]!, { ...limited, code }), null);
      }
      // Without Auto-resume nothing retries, so no time is guessed.
      autoResume = false;
      assert.equal(yield* terminal(runIds[0]!, limited), null);
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(UsageLimitResetFallback, {
        resetAt: () => Effect.succeed(null),
        autoResume: Effect.sync(() => autoResume),
      }),
    );
  });
});
