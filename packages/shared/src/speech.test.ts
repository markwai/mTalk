import { describe, expect, it } from "vite-plus/test";
import {
  ChatAttachmentId,
  ComposerContextId,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  SPEECH_MAX_OPTIONS_BYTES,
} from "@t3tools/contracts";

import {
  chooseSetupSpeechModel,
  composeVoiceClipMessageText,
  decodeSpeechPcmRequest,
  decodeVoiceClipWavPcm16,
  encodeSpeechPcm16,
  encodeSpeechPcmRequest,
  encodeSpeechWav,
  recommendSpeechModels,
  resolveSpeechVocabulary,
} from "./speech.ts";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  formatComposerContextReference,
} from "./composerContextReferences.ts";

describe("speech PCM request framing", () => {
  it("round-trips options and unaligned PCM without changing audio bytes", () => {
    const pcm = new Uint8Array(new Float32Array([0.25, -0.5]).buffer);
    const options = { ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechLanguage: "fr" };
    const body = encodeSpeechPcmRequest(pcm, options);
    const pool = new Uint8Array(body.length + 3);
    pool.set(body, 3);
    expect(decodeSpeechPcmRequest(pool.subarray(3))).toEqual({ pcm, options });
  });

  it("rounds and clamps Float32 to the PCM16 the live stream sends", () => {
    const pcm16 = encodeSpeechPcm16(new Float32Array([0.5, -1, 2]));
    expect([...new Int16Array(pcm16.buffer)]).toEqual([16384, -32768, 32767]);
  });

  it("accepts recordings from clients that predate silence filtering", () => {
    const metadata = new TextEncoder().encode(
      JSON.stringify({
        speechLanguage: "fr",
        speechTranslateToEnglish: false,
        speechCustomWords: [],
        speechRemoveFillerWords: false,
      }),
    );
    const body = new Uint8Array(4 + metadata.length + 4);
    new DataView(body.buffer).setUint32(0, metadata.length, true);
    body.set(metadata, 4);
    expect(decodeSpeechPcmRequest(body).options).toEqual({
      ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      speechLanguage: "fr",
      speechRemoveFillerWords: false,
      speechSilenceFiltering: true,
    });
  });

  it("widens 16-bit PCM, which a server that reads only Float32 rejects as oversized options", () => {
    const s16le = new Uint8Array(new Int16Array([0, 16384, -32768]).buffer);
    const body = encodeSpeechPcmRequest({ s16le }, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
    expect(new DataView(body.buffer).getUint32(0, true)).toBeGreaterThan(SPEECH_MAX_OPTIONS_BYTES);
    // The samples start on an even byte in one of these frames and an odd byte in the other.
    const pool = new Uint8Array(body.length + 1);
    pool.set(body, 1);
    for (const frame of [body, pool.subarray(1)]) {
      expect(decodeSpeechPcmRequest(frame).pcm).toEqual(
        new Uint8Array(new Float32Array([0, 0.5, -1]).buffer),
      );
    }
    expect(() => decodeSpeechPcmRequest(body.subarray(0, -1))).toThrow(
      "Invalid 16-bit PCM audio length.",
    );
  });

  it("rejects truncated frames, oversized option lengths and missing audio", () => {
    expect(() => decodeSpeechPcmRequest(new Uint8Array(3))).toThrow();
    const oversized = new Uint8Array(5);
    new DataView(oversized.buffer).setUint32(0, SPEECH_MAX_OPTIONS_BYTES + 1, true);
    expect(() => decodeSpeechPcmRequest(oversized)).toThrow();
    expect(() =>
      decodeSpeechPcmRequest(
        encodeSpeechPcmRequest(new Uint8Array(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS),
      ),
    ).toThrow();
  });
});

describe("resolveSpeechVocabulary", () => {
  it("prefers project spellings and keeps hints out of the dictionary", () => {
    const personal = Array.from({ length: 100 }, (_, index) => ({
      term: `word${index}`,
      aliases: index === 0 ? ["Effect"] : [],
    }));
    const resolved = resolveSpeechVocabulary({
      personal,
      project: [{ term: "effect", aliases: ["a fact"] }],
      hints: ["  T3   Code ", "word1", "", "x".repeat(51), "t3 code"],
    });
    expect(resolved.speechHints).toEqual(["T3 Code"]);
    expect(resolved.speechCustomWords).toHaveLength(100);
    expect(resolved.speechCustomWords.slice(0, 2)).toEqual([
      { term: "effect", aliases: ["a fact"] },
      { term: "word0", aliases: [] },
    ]);
    expect(resolved.speechCustomWords.at(-1)?.term).toBe("word98");
  });
});

describe("chooseSetupSpeechModel", () => {
  const model = (
    id: string,
    languages: string[],
    supportsLanguageDetection: boolean,
    recommended: boolean,
  ) => ({
    id,
    languages,
    supportsLanguageDetection,
    recommended,
    benchmark: {
      accuracy: Object.fromEntries(
        languages.map((language) => [language, { errorPercent: recommended ? 4 : 10 }]),
      ),
      secondsPer30s: { accelerated: 2, cpu: 3 },
    },
  });
  const catalog = [
    model("unrecommended", ["en", "de", "es"], true, false),
    model("english", ["en"], false, true),
    model("fixed", ["en", "de"], false, true),
    model("detecting", ["en", "de", "fr"], true, true),
  ];

  it.each([
    [
      "keeps the selected English model for an English speaker",
      "english",
      "auto",
      ["en"],
      { id: "english", language: "en" },
    ],
    [
      "skips models that would transcribe English instead of German",
      "english",
      "auto",
      ["de", "en"],
      { id: "detecting", language: "de" },
    ],
    [
      "accepts a model without detection for a chosen language",
      "english",
      "de",
      ["en"],
      { id: "fixed", language: "de" },
    ],
    ["offers nothing when no model transcribes the language", "english", "auto", ["ja"], undefined],
  ] as const)("%s", (_, selectedModelId, intent, preferred, expected) => {
    const choice = chooseSetupSpeechModel(catalog, {
      selectedModelId,
      intent,
      preferred,
      benchmarkTier: "accelerated",
    });
    expect(choice && { id: choice.model.id, language: choice.language }).toEqual(expected);
  });
});

describe("recommendSpeechModels", () => {
  const model = (
    id: string,
    errors: Record<string, number>,
    wait: number | null,
    cpu: number | null,
  ) => ({
    id,
    languages: Object.keys(errors),
    benchmark: {
      accuracy: Object.fromEntries(
        Object.entries(errors).map(([language, errorPercent]) => [language, { errorPercent }]),
      ),
      secondsPer30s: { accelerated: wait, cpu },
    },
  });
  const models = [
    model("balanced", { en: 4, de: 16 }, 2, 7),
    model("fast", { en: 7, de: 7 }, 1, 3),
    model("accurate", { en: 2, de: 2 }, 8, 20),
    model("incomplete", { en: 1 }, 1, 1),
  ];

  it("balances all requested languages and assigns each model its first role", () => {
    expect([...recommendSpeechModels(models.slice(0, 3), ["en"], "accelerated")]).toEqual([
      ["balanced", "recommended"],
      ["fast", "faster"],
      ["accurate", "accurate"],
    ]);
    expect([...recommendSpeechModels(models, ["en", "de", "de"], "accelerated")]).toEqual([
      ["fast", "recommended"],
      ["accurate", "accurate"],
    ]);
    expect([...recommendSpeechModels(models.slice(0, 3), ["en"], "cpu")]).toEqual([
      ["fast", "recommended"],
      ["balanced", "accurate"],
    ]);
    expect([...recommendSpeechModels(models, ["en", "de"], "cpu")]).toEqual([
      ["fast", "recommended"],
    ]);
  });
});

describe("decodeVoiceClipWavPcm16", () => {
  it("extracts exact 16 kHz mono PCM16 bytes from canonical WAVs and WAVs with extra RIFF chunks", () => {
    const pcm = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06]);
    const canonical = encodeSpeechWav({ s16le: pcm });
    expect([...(decodeVoiceClipWavPcm16(canonical) ?? [])]).toEqual([...pcm]);

    // Insert a 12-byte JUNK chunk (8-byte header + 4-byte payload) between fmt and data.
    const withJunk = new Uint8Array(canonical.byteLength + 12);
    withJunk.set(canonical.subarray(0, 36), 0);
    const view = new DataView(withJunk.buffer);
    view.setUint32(4, withJunk.byteLength - 8, true);
    withJunk.set([0x4a, 0x55, 0x4e, 0x4b], 36);
    view.setUint32(40, 4, true);
    withJunk.set([0xde, 0xad, 0xbe, 0xef], 44);
    withJunk.set(canonical.subarray(36), 48);
    expect([...(decodeVoiceClipWavPcm16(withJunk) ?? [])]).toEqual([...pcm]);
  });

  it("rejects wrong sample rates, stereo audio, and truncated WAV headers", () => {
    const valid = encodeSpeechWav({ s16le: new Uint8Array([0, 0, 1, 0]) });
    const stereo = Uint8Array.from(valid);
    new DataView(stereo.buffer).setUint16(22, 2, true);
    expect(decodeVoiceClipWavPcm16(stereo)).toBeNull();

    const rate48k = Uint8Array.from(valid);
    new DataView(rate48k.buffer).setUint32(24, 48_000, true);
    expect(decodeVoiceClipWavPcm16(rate48k)).toBeNull();

    expect(decodeVoiceClipWavPcm16(valid.subarray(0, 20))).toBeNull();

    // Streaming-header WAV with a truncated data chunk is rejected rather than clamped.
    const truncated = Uint8Array.from(valid);
    new DataView(truncated.buffer).setUint32(4, 0xffffffff, true);
    new DataView(truncated.buffer).setUint32(40, 128, true);
    expect(decodeVoiceClipWavPcm16(truncated)).toBeNull();
  });
});

describe("composeVoiceClipMessageText", () => {
  const clip = (id: string, transcript: string) => ({
    type: "file" as const,
    id: id as never,
    name: "recording-1700000000000.wav",
    mimeType: "audio/wav",
    sizeBytes: 320_044,
    transcription: { status: "completed" as const, transcript },
  });

  it("replaces bootstrap prompt while preserving Ultrathink prefix and combines user prose", () => {
    expect(
      composeVoiceClipMessageText(ATTACHMENT_ONLY_BOOTSTRAP_PROMPT, [clip("a1", "hello world")]),
    ).toBe("hello world");

    expect(
      composeVoiceClipMessageText(`Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`, [
        clip("a1", "think deeply"),
      ]),
    ).toBe("Ultrathink:\nthink deeply");

    expect(
      composeVoiceClipMessageText("Please check:", [
        clip("a1", "first clip"),
        clip("a2", "second clip"),
      ]),
    ).toBe("Please check:\n\nfirst clip\n\nsecond clip");
  });

  it("replaces inline voice-clip context references in place and clamps to maxChars", () => {
    const contextId = ComposerContextId.make("ctx-1");
    const context = {
      version: 1 as const,
      records: [
        {
          version: 1 as const,
          kind: "file" as const,
          contextId,
          label: "recording-1700000000000.wav",
          attachmentId: ChatAttachmentId.make("a1"),
          name: "recording-1700000000000.wav",
          mimeType: "audio/wav",
          sizeBytes: 320_044,
        },
      ],
    };
    const chip = formatComposerContextReference({
      kind: "file",
      label: "recording-1700000000000.wav",
      contextId,
    });
    expect(
      composeVoiceClipMessageText(`Before ${chip} after`, [clip("a1", "middle words")], context),
    ).toBe("Before middle words after");

    expect(
      composeVoiceClipMessageText(
        ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
        [clip("a1", "abcdef")],
        undefined,
        4,
      ),
    ).toBe("abcd");
  });
});
