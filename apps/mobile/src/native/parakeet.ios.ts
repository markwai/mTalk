import * as Schema from "effect/Schema";
import { requireOptionalNativeModule } from "expo";
import { getNativeLocales, msg, type Msg } from "gt-react-native";
import { translatableMessage } from "@t3tools/client-runtime/errors";

import {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import type { ParakeetModel, ParakeetState } from "./parakeet";

export type { ParakeetModel, ParakeetState, ParakeetStatus } from "./parakeet";

interface ParakeetNative {
  getParakeetState: () => ParakeetState;
  downloadParakeet: () => Promise<void>;
  cancelParakeetDownload: () => Promise<void>;
  removeParakeet: () => Promise<void>;
  prepareParakeet: () => Promise<void>;
  transcribeWithParakeet: (uri: string) => Promise<string>;
  addListener: (
    event: "onParakeetState",
    listener: (state: ParakeetState) => void,
  ) => { remove(): void };
}

const native = requireOptionalNativeModule<ParakeetNative>("T3VoiceTranscription");
const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

/** Parakeet v3's 25 European languages. */
const PARAKEET_LANGUAGES = new Set(
  "bg hr cs da nl en et fi fr de el hu it lv lt mt pl pt ro sk sl es sv ru uk".split(" "),
);

/** Parakeet reports no language, so spacing follows the first phone language it supports. */
export function parakeetSpacingLocale(preferred: readonly string[]): string {
  return (
    preferred.find((locale) => PARAKEET_LANGUAGES.has(locale.split(/[-_]/)[0]!.toLowerCase())) ??
    "en"
  );
}

function nativeCode(error: unknown): string | null {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : null;
}

const downloadMessage = () => msg("Download Parakeet in Settings → Voice.");

/** What a failed Parakeet call means for a dictation. No speech becomes an empty transcript. */
export function parakeetDictationError(error: unknown): VoiceTranscriptionError | "no-speech" {
  if (isVoiceTranscriptionError(error)) return error;
  switch (nativeCode(error)) {
    case "ERR_PARAKEET_NO_SPEECH":
      return "no-speech";
    case "ERR_PARAKEET_NOT_DOWNLOADED":
    case "ERR_PARAKEET_DAMAGED":
      return new VoiceTranscriptionError({
        code: "unavailable",
        ...translatableMessage(downloadMessage()),
      });
    case "ERR_PARAKEET_LOAD_FAILED":
      return new VoiceTranscriptionError({
        code: "transcription-failed",
        ...translatableMessage(msg("Parakeet could not be loaded. Try again.")),
        cause: error,
      });
    case "ERR_PARAKEET_UNSUPPORTED":
      return new VoiceTranscriptionError({
        code: "unavailable",
        ...translatableMessage(msg("Parakeet needs a newer device. See Settings → Voice.")),
      });
    default:
      return new VoiceTranscriptionError({
        code: "transcription-failed",
        ...translatableMessage(msg("Voice transcription failed.")),
        cause: error,
      });
  }
}

/** The message a failed download shows; null when it was stopped and the row says so. */
export function parakeetDownloadError(error: unknown): string | Msg | null {
  switch (nativeCode(error)) {
    case "ERR_PARAKEET_CANCELLED":
    case "ERR_PARAKEET_INTERRUPTED":
      return null;
    case "ERR_PARAKEET_STORAGE":
      return msg("Not enough free storage. Parakeet needs about 480 MB.");
    case "ERR_PARAKEET_DAMAGED":
      return msg("Parakeet could not be prepared on this device. Try downloading it again.");
    case "ERR_PARAKEET_UNSUPPORTED":
      return msg("Parakeet needs a newer device.");
    default:
      return msg("Parakeet could not be downloaded. Check your connection and try again.");
  }
}

function createParakeetModel(native: ParakeetNative): ParakeetModel {
  let dictations = 0;
  return {
    getState: () => native.getParakeetState(),
    subscribe: (listener) => {
      const subscription = native.addListener("onParakeetState", listener);
      return () => subscription.remove();
    },
    download: () => native.downloadParakeet().then(() => null, parakeetDownloadError),
    cancelDownload: () => native.cancelParakeetDownload(),
    remove: () => native.removeParakeet(),
    isInUse: () => dictations > 0,
    transcriber: (): VoiceTranscriber => ({
      prepare: async ({ signal }) => {
        throwIfVoiceTranscriptionAborted(signal);
        dictations += 1;
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          dictations -= 1;
        };
        signal.addEventListener("abort", release, { once: true });
        // Loads while the user speaks; a load failure surfaces when they finish (A17).
        void native.prepareParakeet().catch(() => {});
        return {
          locale: parakeetSpacingLocale([
            ...getNativeLocales(),
            Intl.DateTimeFormat().resolvedOptions().locale,
          ]),
          transcribe: async (uri, { signal }) => {
            try {
              throwIfVoiceTranscriptionAborted(signal);
              const text = await native.transcribeWithParakeet(uri);
              throwIfVoiceTranscriptionAborted(signal);
              return text;
            } catch (error) {
              throwIfVoiceTranscriptionAborted(signal);
              const failure = parakeetDictationError(error);
              if (failure === "no-speech") return "";
              throw failure;
            } finally {
              release();
            }
          },
        };
      },
    }),
  };
}

export const parakeetModel: ParakeetModel | null =
  typeof native?.downloadParakeet === "function" ? createParakeetModel(native) : null;
