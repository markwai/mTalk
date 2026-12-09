import * as DateTime from "effect/DateTime";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { WorkstreamDispatchGuard } from "./dispatchGuard.ts";
import { workstreamTargetRefusal } from "./delivery.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const database = SqlitePersistence.layerMemory;
const layer = Layer.mergeAll(
  database,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(database)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "workstream-dispatch" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  ),
);
it.layer(layer)("workstream dispatch guard", (it) => {
  it.effect(
    "checks live state under the command lock before reopening, and replays accepted receipts",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("member");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project"),
          title: "Member",
          tags: ["ws:Goal"],
          modelSelection: { instanceId, model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        assert.deepEqual((yield* projections.getThreadShell(threadId))?.tags, ["ws:Goal"]);
        const check = (shell: Parameters<typeof workstreamTargetRefusal>[0]) =>
          workstreamTargetRefusal(shell, "Goal", 0);
        assert.isUndefined(check(yield* projections.getThreadShell(threadId)));
        const shell = (yield* projections.getThreadShell(threadId))!;
        assert.equal(
          workstreamTargetRefusal(
            { ...shell, snoozedUntil: DateTime.makeUnsafe("2030-01-01T00:00:00Z") },
            "Goal",
            0,
          ),
          "That thread is snoozed.",
        );
        assert.isUndefined(
          workstreamTargetRefusal(
            { ...shell, snoozedUntil: DateTime.makeUnsafe("1970-01-01T00:00:00Z") },
            "Goal",
            1,
          ),
        );
        assert.strictEqual(
          workstreamTargetRefusal({ ...shell, archivedAt: DateTime.makeUnsafe(0) }, "Goal", 0),
          "That thread is archived.",
        );
        assert.strictEqual(
          workstreamTargetRefusal({ ...shell, pendingRuntimeRequest: {} as never }, "Goal", 0),
          "That thread is awaiting an approval or question.",
        );
        // Another device settles after preflight, before dispatch obtains the target lock.
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("settle"),
          threadId,
        });
        const command = {
          type: "message.dispatch",
          commandId: CommandId.make("send"),
          threadId,
          messageId: MessageId.make("message"),
          text: "  exact\n",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          explicitQueue: true,
          createdBy: "user",
          creationSource: "web",
        } as const;
        const refused = yield* orchestrator
          .dispatch(command)
          .pipe(
            Effect.provideService(WorkstreamDispatchGuard, { commandId: command.commandId, check }),
            Effect.flip,
          );
        assert.equal(refused._tag, "OrchestratorCommandRejectedError");
        assert.isNotNull((yield* projections.getThreadShell(threadId))?.settledAt);
        assert.equal(
          (yield* projections.getThreadRecords(threadId, ["messages"])).messages.length,
          0,
        );
        yield* orchestrator.dispatch({
          type: "thread.unsettle",
          reason: "user",
          commandId: CommandId.make("reopen"),
          threadId,
        });
        yield* orchestrator
          .dispatch(command)
          .pipe(
            Effect.provideService(WorkstreamDispatchGuard, { commandId: command.commandId, check }),
          );
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop"),
          threadId,
        });
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("settle-again"),
          threadId,
        });
        const replay = yield* orchestrator
          .dispatch(command)
          .pipe(
            Effect.provideService(WorkstreamDispatchGuard, { commandId: command.commandId, check }),
          );
        assert.isTrue(replay.replayed);
        assert.isNotNull((yield* projections.getThreadShell(threadId))?.settledAt);
        assert.equal(
          (yield* projections.getThreadRecords(threadId, ["messages"])).messages.length,
          1,
        );
        yield* orchestrator.dispatch({
          type: "thread.unsettle",
          reason: "user",
          commandId: CommandId.make("reopen-move"),
          threadId,
        });
        yield* orchestrator.dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make("move"),
          threadId,
          tag: "ws:Other",
          tagged: true,
        });
        const moved = {
          ...command,
          commandId: CommandId.make("send-moved"),
          messageId: MessageId.make("message-moved"),
        };
        const membershipRefusal = yield* orchestrator
          .dispatch(moved)
          .pipe(
            Effect.provideService(WorkstreamDispatchGuard, { commandId: moved.commandId, check }),
            Effect.flip,
          );
        assert.equal(membershipRefusal._tag, "OrchestratorCommandRejectedError");
        assert.equal(
          (yield* projections.getThreadRecords(threadId, ["messages"])).messages.length,
          1,
        );
      }),
  );
});
