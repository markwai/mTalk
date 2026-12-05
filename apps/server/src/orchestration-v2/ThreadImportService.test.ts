import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  THREAD_MOVE_MESSAGE_NOT_SENT_CODE,
  isThreadMoveMessage,
  threadMoveMessageId,
  threadMoveUserMessageId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadImportService from "./ThreadImportService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

// A thread handed off from another environment arrives with its conversation as run-less
// imported history, which the orchestrator hands to the first run here. The run itself is
// the orchestrator's; this covers what the import writes and that a retry writes nothing.

const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const source = {
  environmentId: EnvironmentId.make("environment:laptop"),
  threadId: ThreadId.make("thread:on-the-laptop"),
  handoffId: "handoff-1",
};
const history = [
  {
    role: "user" as const,
    text: "Find why the login test flakes.",
    createdAt: "2026-10-06T10:00:00.000Z",
  },
  {
    role: "assistant" as const,
    text: "The session cookie races the redirect.",
    createdAt: "2026-10-06T10:01:00.000Z",
  },
];
const request = {
  source,
  projectId: ProjectId.make("project:box"),
  title: "Flaky login test",
  modelSelection,
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  linkOrigin: { sessionId: "session-laptop", label: "T3 Code · Laptop" },
  messages: history,
  continuationPrompt: "Carry on from where you stopped on the laptop.",
};

const stores = Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const layerFor = (dispatched: Ref.Ref<ReadonlyArray<CommandId>>, rejectContinuation = false) =>
  ThreadImportService.layer.pipe(
    Layer.provide(
      Layer.unwrap(
        Effect.gen(function* () {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          return Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (threadId) => projections.getThreadShell(threadId).pipe(Effect.orDie),
            dispatch: (command) =>
              Ref.update(dispatched, (seen) => [...seen, command.commandId]).pipe(
                Effect.andThen(
                  rejectContinuation
                    ? Effect.fail(
                        new OrchestratorDispatchError({
                          commandId: command.commandId,
                          commandType: command.type,
                          cause: "The model is unavailable.",
                        }),
                      )
                    : Effect.succeed({} as never),
                ),
              ),
            getThreadRecords: (threadId) =>
              Effect.succeed({
                runs: [
                  { id: RunId.make("run:continued"), userMessageId: threadMoveMessageId(threadId) },
                  {
                    id: RunId.make("run:message"),
                    userMessageId: threadMoveUserMessageId(threadId),
                  },
                  { id: RunId.make("run:later"), userMessageId: "message:later" },
                ],
              } as never),
            // A sent message is the orchestrator's to write; a mock dispatch writes none.
            getMessagesById: (threadId, ids) =>
              Ref.get(dispatched).pipe(
                Effect.flatMap((seen) =>
                  seen.some((id) => id.endsWith(":message")) && !rejectContinuation
                    ? Effect.succeed(
                        new Map(ids.map((id) => [id, { id, runId: RunId.make("run:message") }])),
                      )
                    : projections.getThreadProjection(threadId).pipe(
                        Effect.map(
                          (projection) =>
                            new Map(
                              projection.messages
                                .filter((message) => ids.includes(message.id))
                                .map((message) => [message.id, message]),
                            ),
                        ),
                        Effect.orElseSucceed(() => new Map()),
                      ),
                ),
              ) as never,
          });
        }),
      ),
    ),
    Layer.provide(EventSink.layer),
    Layer.provideMerge(stores),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-thread-import-" })),
    Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Layer.provide(NodeServices.layer),
  );

it.effect("an import writes the conversation as imported history, once", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      const first = yield* imports.importThread(request);
      assert.isTrue(first.created);
      assert.equal(first.runId, RunId.make("run:continued"));
      const projection = yield* projections.getThreadProjection(first.threadId);
      assert.equal(projection.thread.historyOrigin, "v1_import");
      assert.deepEqual(projection.thread.linkOrigin, request.linkOrigin);
      assert.deepEqual(
        projection.messages.map((message) => [message.role, message.text, message.runId]),
        history.map((message) => [message.role, message.text, null]),
      );

      // A retry returns the same thread, writes nothing, and replays the same command.
      const retried = yield* imports.importThread(request);
      assert.deepEqual(retried, { ...first, created: false });
      const after = yield* projections.getThreadProjection(first.threadId);
      assert.equal(after.messages.length, history.length);
      const commands = yield* Ref.get(dispatched);
      assert.equal(commands.length, 2);
      assert.equal(commands[0], commands[1]);

      // Landing in another project is refused, not silently moved.
      const moved = yield* imports
        .importThread({ ...request, projectId: ProjectId.make("project:other") })
        .pipe(Effect.flip);
      assert.equal(moved._tag, "ThreadImportProjectMismatchError");

      // Another link cannot continue a thread it did not move here.
      const foreign = yield* imports
        .importThread({
          ...request,
          linkOrigin: { sessionId: "session-other", label: "T3 Code · Other" },
        })
        .pipe(Effect.flip);
      assert.equal(foreign._tag, "ThreadImportOtherLinkError");

      // Another handoff of the same source thread is a new thread; without a prompt, no run.
      const again = yield* imports.importThread({
        ...request,
        source: { ...source, handoffId: "handoff-2" },
        continuationPrompt: undefined,
      });
      assert.notEqual(again.threadId, first.threadId);
      assert.isNull(again.runId);
      assert.equal((yield* Ref.get(dispatched)).length, 2);
    }).pipe(Effect.provide(layerFor(dispatched)));
  }),
);

it.effect("a continuation failure still confirms the imported thread", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const first = yield* imports.importThread(request);
      assert.isTrue(first.created);
      assert.isNull(first.runId);
      const retried = yield* imports.importThread(request);
      assert.deepEqual(retried, { ...first, created: false });
    }).pipe(Effect.provide(layerFor(dispatched, true)));
  }),
);

const { continuationPrompt: _prompt, ...withoutPrompt } = request;
const carrying = {
  ...withoutPrompt,
  source: { ...source, handoffId: "handoff-with-message" },
  message: { text: "MOVED_MESSAGE: run the e2e suite here.", attachments: [] },
};

it.effect("a carried message runs as the user's own after the move's divider, once", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      const first = yield* imports.importThread(carrying);
      assert.equal(first.runId, RunId.make("run:message"));
      const projection = yield* projections.getThreadProjection(first.threadId);
      const divider = projection.messages.at(-1);
      // The divider follows the history and names where the thread came from.
      assert.equal(divider?.id, threadMoveMessageId(first.threadId));
      assert.isTrue(divider !== undefined && isThreadMoveMessage(divider));
      assert.deepEqual(divider?.linkedSender, {
        environmentId: source.environmentId,
        threadId: source.threadId,
        title: request.title,
      });
      // Clients draw the timeline from turn items, so the item names the sender too.
      const dividerItem = projection.turnItems.find(
        (item) => item.type === "user_message" && item.messageId === divider?.id,
      );
      assert.isTrue(
        dividerItem !== undefined && isThreadMoveMessage({ ...dividerItem, id: divider!.id }),
      );
      // The message, not the canned prompt, starts the thread there.
      assert.deepEqual(yield* Ref.get(dispatched), [
        CommandId.make(`command:thread-import:${first.threadId}:message`),
      ]);

      // A retried import finds the message and sends nothing more.
      const retried = yield* imports.importThread(carrying);
      assert.deepEqual(retried, { ...first, created: false });
      assert.equal((yield* Ref.get(dispatched)).length, 1);
    }).pipe(Effect.provide(layerFor(dispatched)));
  }),
);

it.effect("a carried message that cannot start stays in the thread as not sent", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      const first = yield* imports.importThread(carrying);
      assert.isNull(first.runId);
      const projection = yield* projections.getThreadProjection(first.threadId);
      const kept = projection.messages.find(
        (message) => message.id === threadMoveUserMessageId(first.threadId),
      );
      assert.equal(kept?.text, carrying.message.text);
      assert.equal(kept?.createdBy, "user");
      const items = projection.turnItems.filter((item) => item.runId === null);
      const userItem = items.find(
        (item) => item.type === "user_message" && item.messageId === kept?.id,
      );
      assert.equal(userItem?.status, "failed");
      const error = items.find((item) => item.type === "error");
      assert.isTrue(
        error?.type === "error" &&
          error.failure.code === THREAD_MOVE_MESSAGE_NOT_SENT_CODE &&
          error.failure.message === "Not sent: The model is unavailable.",
      );

      // A retry neither sends it again nor records it twice.
      yield* imports.importThread(carrying);
      assert.equal((yield* Ref.get(dispatched)).length, 1);
    }).pipe(Effect.provide(layerFor(dispatched, true)));
  }),
);
