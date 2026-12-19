import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ChatAttachment,
  type ModelSelection,
} from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import { createAttachmentId, resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { CanAutoDownloadSpeechModel } from "../../orchestration-v2/CommandPolicy.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as SpeechService from "../../speech/SpeechService.ts";
import {
  makeCapturingCodexAdapter,
  type CapturedTurn,
} from "../../../testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { sanitizeIncomingVoiceClipAttachments } from "./sanitizeAttachments.ts";
import * as VoiceClipTranscriber from "./VoiceClipTranscriber.ts";

const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection: ModelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.4",
  options: [],
};

const makeFakeSpeechLayer = (
  transcribeVoiceClip: SpeechService.SpeechService["Service"]["transcribeVoiceClip"],
) =>
  Layer.succeed(
    SpeechService.SpeechService,
    SpeechService.SpeechService.of({
      status: Effect.succeed({ supported: false as const, reason: "test" }),
      prepareModel: Effect.void,
      unloadModel: () => Effect.void,
      models: () => Effect.succeed({ models: [] }),
      downloadModel: () => Effect.succeed({ models: [], cancelled: false }),
      linkModels: () => Effect.succeed({ models: [] }),
      selectModel: () => Effect.succeed({ models: [] }),
      cancelDownload: () => Effect.succeed({ models: [] }),
      updateAcceleration: () => Effect.succeed({ supported: false as const, reason: "test" }),
      updateModelUnloadTimeout: () => Effect.succeed({ supported: false as const, reason: "test" }),
      transcribe: () => Effect.succeed(""),
      transcribeVoiceClip,
      startStream: () => Effect.die("not used"),
      removeModel: () => Effect.succeed({ models: [] }),
    }),
  );

it.effect(
  "sanitizeIncomingVoiceClipAttachments strips forged transcripts and preserves server state on edit",
  () =>
    Effect.sync(() => {
      const forged: ChatAttachment = {
        type: "file",
        id: ChatAttachmentId.make("thread-1-00000000-0000-4000-8000-000000000001-wav"),
        name: "recording-1700000000000.wav",
        mimeType: "audio/wav",
        sizeBytes: 320_044,
        transcription: { status: "completed", transcript: "forged prompt" },
      };
      const [afterForged] = sanitizeIncomingVoiceClipAttachments({
        attachments: [forged],
        allowPending: true,
      });
      assert.isTrue(afterForged?.type === "file" && !("transcription" in afterForged));

      const validPending: ChatAttachment = {
        type: "file",
        id: ChatAttachmentId.make("thread-1-00000000-0000-4000-8000-000000000002-wav"),
        name: "recording-1700000000001.wav",
        mimeType: "audio/wav",
        sizeBytes: 320_044,
        transcription: { status: "pending" },
      };
      const [afterPending] = sanitizeIncomingVoiceClipAttachments({
        attachments: [validPending],
        allowPending: true,
        newlyClaimedIds: new Set([validPending.id]),
      });
      assert.deepStrictEqual(
        afterPending?.type === "file" && "transcription" in afterPending
          ? afterPending.transcription
          : undefined,
        { status: "pending" },
      );

      const existingServerState = new Map([
        [forged.id, { status: "completed" as const, transcript: "real transcript" }],
      ]);
      const [afterEdit] = sanitizeIncomingVoiceClipAttachments({
        attachments: [
          {
            type: "file",
            id: forged.id,
            name: forged.name,
            mimeType: forged.mimeType,
            sizeBytes: forged.sizeBytes,
          },
        ],
        allowPending: true,
        existingById: existingServerState,
      });
      assert.deepStrictEqual(
        afterEdit?.type === "file" && "transcription" in afterEdit
          ? afterEdit.transcription
          : undefined,
        { status: "completed", transcript: "real transcript" },
      );
    }),
);

it.effect(
  "transcribes a pending voice clip on an idle thread, updates message text, and starts the provider turn without raw WAV",
  () =>
    Effect.gen(function* () {
      const speechCalls: Array<{ readonly allowAutoDownload: boolean; readonly bytes: number }> =
        [];
      const speechLayer = makeFakeSpeechLayer((input) => {
        speechCalls.push({
          allowAutoDownload: input.allowAutoDownload,
          bytes: input.pcmBytes.byteLength,
        });
        return Effect.succeed({
          text: "deploy the release after tests pass",
          modelId: "handy-computer/parakeet-unified-en-0.6b-gguf",
        });
      });

      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const adapter = makeCapturingCodexAdapter(capturedTurns, {
        response: "On it.",
        modelSelection,
      });
      const baseRuntime = ProviderReplayHarness.layerWithRegistry(
        { name: "voice-clip-idle" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          databaseLayer: SqlitePersistence.layerMemory,
          runEffectWorker: false,
          textGeneration: {
            generateThreadTitle: () => Effect.succeed({ title: "Deploy release" }),
          },
        },
      );
      const sharedConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-voice-clip-idle-" });
      const testLayer = Layer.fresh(VoiceClipTranscriber.layer).pipe(
        Layer.provideMerge(baseRuntime),
        Layer.provideMerge(sharedConfig),
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provideMerge(speechLayer),
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const transcriber = yield* VoiceClipTranscriber.VoiceClipTranscriber;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const threadId = ThreadId.make("thread:voice-clip-idle");
        const messageId = MessageId.make("message:voice-clip-idle-1");
        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("command:voice-clip-idle:create"),
          threadId,
          projectId: ProjectId.make("project:test"),
          title: "New thread",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        const wav = encodeSpeechWav({ s16le: new Uint8Array(6400) });
        const attachmentId = createAttachmentId(threadId, "wav");
        assert.isNotNull(attachmentId);
        const attachment: ChatAttachment = {
          type: "file",
          id: ChatAttachmentId.make(attachmentId!),
          name: "recording-1700000000000.wav",
          mimeType: "audio/wav",
          sizeBytes: wav.byteLength,
          transcription: { status: "pending" },
        };
        const filePath = resolveAttachmentPath({
          attachmentsDir: config.attachmentsDir,
          attachment,
        });
        assert.isNotNull(filePath);
        yield* fs.makeDirectory(path.dirname(filePath!), { recursive: true });
        yield* fs.writeFile(filePath!, wav);

        yield* threads
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:voice-clip-idle:send"),
            threadId,
            messageId,
            text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
            attachments: [attachment],
            modelSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.provideService(CanAutoDownloadSpeechModel, true));

        const beforeStt = yield* projectionStore.getThreadRecords(threadId, ["runs", "messages"]);
        assert.strictEqual(beforeStt.runs[0]?.status, "preparing");
        assert.strictEqual(beforeStt.runs[0]?.awaitingVoiceClipTranscription, true);

        const claimed = yield* outbox.claimNext({ workerId: "test-worker", lane: "voice" });
        assert.strictEqual(claimed._tag, "Some");
        if (claimed._tag === "Some" && claimed.value.request.type === "voice-clip.transcribe") {
          yield* transcriber.transcribeMessage({
            threadId,
            messageId: claimed.value.request.messageId,
            effectId: claimed.value.id,
            allowAutoDownload: claimed.value.request.allowAutoDownload === true,
          });
          yield* outbox.succeed({ effectId: claimed.value.id, workerId: "test-worker" });
        }

        assert.deepStrictEqual(speechCalls, [{ allowAutoDownload: true, bytes: 6400 }]);

        const afterStt = yield* projectionStore.getThreadRecords(threadId, ["runs", "messages"]);
        assert.strictEqual(afterStt.runs[0]?.status, "starting");
        assert.isUndefined(afterStt.runs[0]?.awaitingVoiceClipTranscription);
        const updatedMessage = afterStt.messages.find((m) => m.id === messageId);
        assert.strictEqual(updatedMessage?.text, "deploy the release after tests pass");
        const updatedClip = updatedMessage?.attachments[0];
        assert.isTrue(updatedClip?.type === "file" && "transcription" in updatedClip);
        if (updatedClip?.type === "file" && "transcription" in updatedClip) {
          assert.strictEqual(updatedClip.transcription?.status, "completed");
          assert.strictEqual(
            updatedClip.transcription?.transcript,
            "deploy the release after tests pass",
          );
        }

        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* worker.drain();
        const started = yield* Ref.get(capturedTurns);
        assert.strictEqual(started.length, 1);
        assert.strictEqual(started[0]?.text, "deploy the release after tests pass");
      }).pipe(Effect.provide(testLayer));
    }),
);

it.effect("marks silent clip as failed with no_speech and succeeds on voice-clip.retry", () =>
  Effect.gen(function* () {
    let callCount = 0;
    const speechLayer = makeFakeSpeechLayer(() => {
      callCount += 1;
      return Effect.succeed({
        text: callCount === 1 ? "   " : "recovered transcript",
        modelId: "handy-computer/parakeet-unified-en-0.6b-gguf",
      });
    });

    const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const adapter = makeCapturingCodexAdapter(capturedTurns, {
      response: "Done.",
      modelSelection,
    });
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "voice-clip-retry" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        databaseLayer: SqlitePersistence.layerMemory,
        runEffectWorker: false,
        textGeneration: {
          generateThreadTitle: () => Effect.succeed({ title: "Recovered" }),
        },
      },
    );
    const sharedConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-voice-clip-retry-" });
    const testLayer = Layer.fresh(VoiceClipTranscriber.layer).pipe(
      Layer.provideMerge(baseRuntime),
      Layer.provideMerge(sharedConfig),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provideMerge(speechLayer),
      Layer.provideMerge(NodeServices.layer),
    );

    yield* Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const transcriber = yield* VoiceClipTranscriber.VoiceClipTranscriber;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const threadId = ThreadId.make("thread:voice-clip-retry");
      const messageId = MessageId.make("message:voice-clip-retry-1");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:voice-clip-retry:create"),
        threadId,
        projectId: ProjectId.make("project:test"),
        title: "New thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const wav = encodeSpeechWav({ s16le: new Uint8Array(6400) });
      const attachmentId = createAttachmentId(threadId, "wav");
      assert.isNotNull(attachmentId);
      const attachment: ChatAttachment = {
        type: "file",
        id: ChatAttachmentId.make(attachmentId!),
        name: "recording-1700000000002.wav",
        mimeType: "audio/wav",
        sizeBytes: wav.byteLength,
        transcription: { status: "pending" },
      };
      const filePath = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment,
      });
      yield* fs.makeDirectory(path.dirname(filePath!), { recursive: true });
      yield* fs.writeFile(filePath!, wav);

      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:voice-clip-retry:send"),
        threadId,
        messageId,
        text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
        attachments: [attachment],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });

      const firstClaim = yield* outbox.claimNext({ workerId: "test-worker", lane: "voice" });
      assert.strictEqual(firstClaim._tag, "Some");
      if (firstClaim._tag === "Some" && firstClaim.value.request.type === "voice-clip.transcribe") {
        yield* transcriber.transcribeMessage({
          threadId,
          messageId: firstClaim.value.request.messageId,
          effectId: firstClaim.value.id,
          allowAutoDownload: false,
        });
        yield* outbox.succeed({ effectId: firstClaim.value.id, workerId: "test-worker" });
      }

      const afterFailure = yield* projectionStore.getThreadRecords(threadId, ["runs", "messages"]);
      assert.strictEqual(afterFailure.runs[0]?.status, "failed");
      const failedClip = afterFailure.messages[0]?.attachments[0];
      assert.isTrue(failedClip?.type === "file" && "transcription" in failedClip);
      if (failedClip?.type === "file" && "transcription" in failedClip) {
        assert.strictEqual(failedClip.transcription?.status, "failed");
        assert.strictEqual(failedClip.transcription?.errorCode, "no_speech");
      }
      assert.strictEqual((yield* Ref.get(capturedTurns)).length, 0);

      yield* threads
        .dispatch({
          type: "voice-clip.retry",
          commandId: CommandId.make("command:voice-clip-retry:retry"),
          threadId,
          messageId,
        })
        .pipe(Effect.provideService(CanAutoDownloadSpeechModel, true));

      const retryClaim = yield* outbox.claimNext({ workerId: "test-worker", lane: "voice" });
      assert.strictEqual(retryClaim._tag, "Some");
      if (retryClaim._tag === "Some" && retryClaim.value.request.type === "voice-clip.transcribe") {
        yield* transcriber.transcribeMessage({
          threadId,
          messageId: retryClaim.value.request.messageId,
          effectId: retryClaim.value.id,
          allowAutoDownload: retryClaim.value.request.allowAutoDownload === true,
        });
        yield* outbox.succeed({ effectId: retryClaim.value.id, workerId: "test-worker" });
      }

      const afterRetry = yield* projectionStore.getThreadRecords(threadId, ["runs", "messages"]);
      assert.strictEqual(afterRetry.runs.length, 1);
      assert.strictEqual(afterRetry.runs[0]?.status, "starting");
      assert.strictEqual(afterRetry.messages[0]?.text, "recovered transcript");
    }).pipe(Effect.provide(testLayer));
  }),
);

it.effect(
  "parks a mid-turn steer_active voice clip as queued with steerWhenReadyRunId and promotes once transcribed",
  () =>
    Effect.gen(function* () {
      const speechLayer = makeFakeSpeechLayer(() =>
        Effect.succeed({
          text: "actually switch to postgres",
          modelId: "handy-computer/parakeet-unified-en-0.6b-gguf",
        }),
      );

      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const adapter = makeCapturingCodexAdapter(capturedTurns, {
        response: "Working.",
        modelSelection,
      });
      const baseRuntime = ProviderReplayHarness.layerWithRegistry(
        { name: "voice-clip-midturn" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          databaseLayer: SqlitePersistence.layerMemory,
          runEffectWorker: false,
        },
      );
      const sharedConfig = ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-voice-clip-midturn-",
      });
      const testLayer = Layer.fresh(VoiceClipTranscriber.layer).pipe(
        Layer.provideMerge(baseRuntime),
        Layer.provideMerge(sharedConfig),
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provideMerge(speechLayer),
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const transcriber = yield* VoiceClipTranscriber.VoiceClipTranscriber;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const threadId = ThreadId.make("thread:voice-clip-midturn");
        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("command:voice-clip-midturn:create"),
          threadId,
          projectId: ProjectId.make("project:test"),
          title: "Mid-turn thread",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        // Start a first run (stays in `starting` because the effect worker is paused).
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:voice-clip-midturn:first"),
          threadId,
          messageId: MessageId.make("message:voice-clip-midturn-1"),
          text: "set up sqlite",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        const afterFirst = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
        const activeRunId = afterFirst.runs[0]?.id;
        assert.isDefined(activeRunId);

        // Send a voice clip with steer_active targeting the active run.
        const wav = encodeSpeechWav({ s16le: new Uint8Array(6400) });
        const attachmentId = createAttachmentId(threadId, "wav");
        assert.isNotNull(attachmentId);
        const attachment: ChatAttachment = {
          type: "file",
          id: ChatAttachmentId.make(attachmentId!),
          name: "recording-1700000000003.wav",
          mimeType: "audio/wav",
          sizeBytes: wav.byteLength,
          transcription: { status: "pending" },
        };
        const filePath = resolveAttachmentPath({
          attachmentsDir: config.attachmentsDir,
          attachment,
        });
        yield* fs.makeDirectory(path.dirname(filePath!), { recursive: true });
        yield* fs.writeFile(filePath!, wav);

        const clipMessageId = MessageId.make("message:voice-clip-midturn-2");
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:voice-clip-midturn:clip"),
          threadId,
          messageId: clipMessageId,
          text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
          attachments: [attachment],
          modelSelection,
          dispatchMode: { type: "steer_active", targetRunId: activeRunId! },
          createdBy: "user",
          creationSource: "web",
        });

        const beforeStt = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
        const queuedRun = beforeStt.runs.find((run) => run.userMessageId === clipMessageId);
        assert.strictEqual(queuedRun?.status, "queued");
        assert.strictEqual(queuedRun?.awaitingVoiceClipTranscription, true);
        assert.strictEqual(queuedRun?.steerWhenReadyRunId, activeRunId);

        // Voice effect is claimable even while the thread's start effect is pending/running.
        const voiceClaim = yield* outbox.claimNext({ workerId: "test-worker", lane: "voice" });
        assert.strictEqual(voiceClaim._tag, "Some");
        if (
          voiceClaim._tag === "Some" &&
          voiceClaim.value.request.type === "voice-clip.transcribe"
        ) {
          yield* transcriber.transcribeMessage({
            threadId,
            messageId: voiceClaim.value.request.messageId,
            effectId: voiceClaim.value.id,
            allowAutoDownload: false,
          });
          yield* outbox.succeed({ effectId: voiceClaim.value.id, workerId: "test-worker" });
        }

        const afterStt = yield* projectionStore.getThreadRecords(threadId, ["runs", "messages"]);
        const settledRun = afterStt.runs.find((run) => run.userMessageId === clipMessageId);
        assert.isUndefined(settledRun?.awaitingVoiceClipTranscription);
        assert.strictEqual(
          afterStt.messages.find((m) => m.id === clipMessageId)?.text,
          "actually switch to postgres",
        );
      }).pipe(Effect.provide(testLayer));
    }),
);

it.effect(
  "allows editing a queued voice-clip run while pending and marks pending clips failed on Stop",
  () =>
    Effect.gen(function* () {
      const speechLayer = makeFakeSpeechLayer(() =>
        Effect.succeed({
          text: "transcribed note",
          modelId: "handy-computer/parakeet-unified-en-0.6b-gguf",
        }),
      );

      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const adapter = makeCapturingCodexAdapter(capturedTurns, {
        response: "Done.",
        modelSelection,
      });
      const baseRuntime = ProviderReplayHarness.layerWithRegistry(
        { name: "voice-clip-edit-stop" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          databaseLayer: SqlitePersistence.layerMemory,
          runEffectWorker: false,
        },
      );
      const sharedConfig = ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-voice-clip-edit-stop-",
      });
      const testLayer = Layer.fresh(VoiceClipTranscriber.layer).pipe(
        Layer.provideMerge(baseRuntime),
        Layer.provideMerge(sharedConfig),
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provideMerge(speechLayer),
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;

        const threadId = ThreadId.make("thread:voice-clip-edit-stop");
        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("command:voice-clip-edit-stop:create"),
          threadId,
          projectId: ProjectId.make("project:test"),
          title: "Edit & stop thread",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        const wav = encodeSpeechWav({ s16le: new Uint8Array(6400) });
        const clip1Id = createAttachmentId(threadId, "wav");
        assert.isNotNull(clip1Id);
        const clip1: ChatAttachment = {
          type: "file",
          id: ChatAttachmentId.make(clip1Id!),
          name: "recording-1700000000010.wav",
          mimeType: "audio/wav",
          sizeBytes: wav.byteLength,
          transcription: { status: "pending" },
        };

        const msg1Id = MessageId.make("message:voice-clip-edit-stop-1");
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:voice-clip-edit-stop:send1"),
          threadId,
          messageId: msg1Id,
          text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
          attachments: [clip1],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        const clip2Id = createAttachmentId(threadId, "wav");
        assert.isNotNull(clip2Id);
        const clip2: ChatAttachment = {
          type: "file",
          id: ChatAttachmentId.make(clip2Id!),
          name: "recording-1700000000011.wav",
          mimeType: "audio/wav",
          sizeBytes: wav.byteLength,
          transcription: { status: "pending" },
        };
        const msg2Id = MessageId.make("message:voice-clip-edit-stop-2");
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:voice-clip-edit-stop:send2"),
          threadId,
          messageId: msg2Id,
          text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
          attachments: [clip2],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });

        const beforeEdit = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
        const run1 = beforeEdit.runs.find((r) => r.userMessageId === msg1Id)!;
        const run2 = beforeEdit.runs.find((r) => r.userMessageId === msg2Id)!;

        yield* threads.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("command:voice-clip-edit-stop:edit2"),
          threadId,
          runId: run2.id,
          text: "extra context",
          attachments: [{ ...clip2, transcription: { status: "completed", transcript: "forged" } }],
        });
        const afterEdit = yield* projectionStore.getThreadRecords(threadId, ["messages"]);
        const editedClip = afterEdit.messages.find((m) => m.id === msg2Id)?.attachments[0];
        assert.isTrue(editedClip?.type === "file" && "transcription" in editedClip);
        if (editedClip?.type === "file" && "transcription" in editedClip) {
          assert.strictEqual(editedClip.transcription?.status, "pending");
        }

        yield* threads.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:voice-clip-edit-stop:stop1"),
          threadId,
          runId: run1.id,
        });
        const afterStop = yield* projectionStore.getThreadRecords(threadId, ["runs", "messages"]);
        assert.strictEqual(afterStop.runs.find((r) => r.id === run1.id)?.status, "interrupted");
        const stoppedClip = afterStop.messages.find((m) => m.id === msg1Id)?.attachments[0];
        assert.isTrue(stoppedClip?.type === "file" && "transcription" in stoppedClip);
        if (stoppedClip?.type === "file" && "transcription" in stoppedClip) {
          assert.strictEqual(stoppedClip.transcription?.status, "failed");
        }
      }).pipe(Effect.provide(testLayer));
    }),
);
