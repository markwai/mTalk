import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  AgentChatFileAttachment,
  ChatAttachment,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "./chatAttachment.ts";

const decodeAttachment = Schema.decodeUnknownEffect(ChatAttachment);
const encodeAttachment = Schema.encodeEffect(ChatAttachment);
const decodeAgentFile = Schema.decodeUnknownEffect(AgentChatFileAttachment);

it.effect("tolerates attachment types from newer builds", () =>
  Effect.gen(function* () {
    const attachment = yield* decodeAttachment({
      type: "somethingnew",
      id: "thread-1-00000000-0000-4000-8000-000000000003-glb",
      name: "scene.glb",
      mimeType: "model/gltf-binary",
      sizeBytes: 12,
    });
    assert.strictEqual(attachment.type, "somethingnew");
  }),
);

it.effect("writes a file past the usual cap in a form older readers accept", () =>
  Effect.gen(function* () {
    const sizeBytes = 300 * 1024 * 1024;
    const file = {
      type: "file" as const,
      id: "thread-1-00000000-0000-4000-8000-000000000004-mp4",
      name: "recording.mp4",
      mimeType: "video/mp4",
      sizeBytes,
    };
    const wire = yield* encodeAttachment(file);
    // Older readers reject the whole thread when `sizeBytes` is past the cap they know.
    assert.deepStrictEqual(wire, {
      ...file,
      sizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
      fullSizeBytes: sizeBytes,
    });
    assert.deepStrictEqual(yield* decodeAttachment(wire), file);
  }),
);

it.effect(
  "round-trips voice clip transcription metadata on ChatFileAttachment but not AgentChatFileAttachment",
  () =>
    Effect.gen(function* () {
      const file = {
        type: "file" as const,
        id: "thread-1-00000000-0000-4000-8000-000000000005-wav",
        name: "recording-1700000000000.wav",
        mimeType: "audio/wav",
        sizeBytes: 320_044,
        transcription: {
          status: "completed" as const,
          transcript: "ship it",
          modelId: "handy-computer/parakeet-unified-en-0.6b-gguf",
        },
      };
      const wire = yield* encodeAttachment(file);
      assert.deepStrictEqual(yield* decodeAttachment(wire), file);

      // Also verify round-trip through the fullSizeBytes wire branch.
      const largeFile = { ...file, sizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1024 };
      const largeWire = yield* encodeAttachment(largeFile);
      assert.deepStrictEqual(yield* decodeAttachment(largeWire), largeFile);

      // Agents must never be able to carry transcription fields through AgentChatFileAttachment.
      const decodedAgent = yield* decodeAgentFile(file);
      assert.isFalse("transcription" in decodedAgent);
    }),
);
