import { useMessages } from "gt-react-native";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { AudioModule, RecordingPresets, type RecordingStatus } from "expo-audio";
import { File } from "expo-file-system";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { useCallback, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import { Effect } from "effect";
import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";
import { makeMutable } from "react-native-reanimated";

import {
  type MicrophoneEntry,
  microphoneOrder,
  preferredMicrophoneInput,
  rememberMicrophones,
} from "../../lib/microphonePriority";
import { getLocalVoiceTranscriber } from "../../native/voiceTranscription";
import { createVoiceRecorder } from "../../native/voiceRecorder";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { getNativeShowcaseScene } from "../showcase/nativeShowcaseScene";
import {
  resolveVoiceInputState,
  voiceInputBlocksSubmission,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import { createLazyVoiceRecorder } from "./lazyVoiceRecorder";
import { VOICE_WAVEFORM_SAMPLE_COUNT } from "./voiceInputMetering";
import { VoiceInputSession } from "./voiceInputSession";
import { createVoiceRecordingPermission } from "./voiceRecordingPermission";
import {
  cloudVoiceKeysAtom,
  voiceGrantAtom,
  voiceGrantLoadedAtom,
  voiceRouteAtom,
  voiceSpeechStatusAtom,
} from "./voiceDestination";
import type { VoiceGrant } from "./voiceGrantStorage";
import { deviceVoiceMethod, parakeetStateAtom } from "./deviceVoiceMethod";
import {
  resolveVoiceTranscriber,
  type VoiceRoute,
  type VoiceTranscriberSources,
} from "./voiceTranscriberResolution";
import { parakeetModel } from "../../native/parakeet";
import { environmentCatalog } from "../../connection/catalog";
import { environmentPresentations } from "../../state/presentation";
import { subscribeAppActive } from "../../lib/appState";
import { makePermissionStatusAtom } from "../../lib/permissionStatusAtom";
import {
  acquireAudioSession,
  activateAudioSession,
  releaseAudioSession,
} from "../../lib/audioSession";

// The native constructor expects platform-flattened options, as built by useAudioRecorder.
const { ios: IOS_RECORDING_OPTIONS, android: ANDROID_RECORDING_OPTIONS } =
  RecordingPresets.HIGH_QUALITY;
const VOICE_RECORDING_OPTIONS = {
  extension: RecordingPresets.HIGH_QUALITY.extension,
  sampleRate: RecordingPresets.HIGH_QUALITY.sampleRate,
  numberOfChannels: RecordingPresets.HIGH_QUALITY.numberOfChannels,
  bitRate: RecordingPresets.HIGH_QUALITY.bitRate,
  isMeteringEnabled: true,
  ...(Platform.OS === "ios" ? IOS_RECORDING_OPTIONS : ANDROID_RECORDING_OPTIONS),
};

function keepScreenAwake(tag: string): () => void {
  const activation = activateKeepAwakeAsync(tag);
  void activation.catch(() => {});
  // Release after activation settles, even if the recording ends immediately.
  return () => void activation.then(() => deactivateKeepAwake(tag)).catch(() => {});
}

export const deviceMicrophoneOrder = (saved?: ReadonlyArray<MicrophoneEntry>) =>
  microphoneOrder(saved, Platform.OS === "android" ? "android" : "ios");

/** "checking" until the first availability probe settles; re-probed on foreground. */
export const localVoiceTranscriberAtom = makePermissionStatusAtom<
  VoiceTranscriber | null | "checking"
>({
  label: "mobile:voice-input:transcriber",
  initial: "checking",
  read: () => getLocalVoiceTranscriber().catch(() => null),
}).pipe(Atom.keepAlive);

export const rawAudioChoiceAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences) && preferences.value.dictationEnabled !== false
    ? preferences.value.rawAudioEnabled
    : false;
});

const dictationEnabledAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferences) || preferences.value.dictationEnabled === false)
    return false;
  const destination = get(voiceGrantAtom)?.destination;
  if (!destination) return true;
  if (destination.kind === "cloud") {
    const keysAtom = cloudVoiceKeysAtom(destination.environmentId);
    const keys = get(keysAtom);
    if (!AsyncResult.isSuccess(keys) || keys.value?.[destination.provider]) return true;
    if (!keys.waiting) get.addFinalizer(subscribeAppActive(() => get.refresh(keysAtom)));
    return false;
  }
  const statusAtom = voiceSpeechStatusAtom(destination.environmentId);
  const result = get(statusAtom);
  const status = AsyncResult.getOrElse(result, () => null);
  if (!status?.supported || status.state !== "missing-model") return status?.supported ?? true;
  if (!result.waiting) get.addFinalizer(subscribeAppActive(() => get.refresh(statusAtom)));
  return false;
});

// The mic stays while dictation is on: a tap resolves the transcriber and says why it can't run.
export const voiceInputAvailableAtom = Atom.make(
  (get) => get(dictationEnabledAtom) || getNativeShowcaseScene() !== null,
);

/** Resolves with the first value `select` accepts, re-reading the atom as it changes. */
function waitForAtom<A, B>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<A>,
  select: (value: A) => B | undefined,
  signal: AbortSignal,
): Promise<B> {
  return new Promise<B>((resolve, reject) => {
    let done = false;
    let unsubscribe: (() => void) | null = null;
    const finish = () => {
      done = true;
      unsubscribe?.();
      signal.removeEventListener("abort", abort);
    };
    const abort = () => {
      finish();
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    unsubscribe = registry.subscribe(
      atom,
      (value) => {
        const selected = done ? undefined : select(value);
        if (selected === undefined) return;
        finish();
        resolve(selected);
      },
      { immediate: true },
    );
    if (done) unsubscribe();
  });
}

/** How long a tap waits for a chosen environment that is still connecting, or connected but not ready. */
export const VOICE_ROUTE_CONNECTING_WAIT_MS = 10_000;
export const VOICE_ROUTE_READY_WAIT_MS = 3_000;

/**
 * The chosen environment's transcriber, or why it can't be used. A connection that is still
 * coming up is waited for rather than reported as broken; that wait is never a fallback (D1).
 * "changed" means the saved choice moved while waiting and the caller should read it again.
 */
function waitForVoiceRoute(
  registry: AtomRegistry.AtomRegistry,
  grant: VoiceGrant,
  signal: AbortSignal,
): Promise<VoiceRoute | "changed"> {
  const presentation = environmentPresentations.presentationAtom(grant.destination.environmentId);
  return new Promise((resolve, reject) => {
    let done = false;
    let connecting: ReturnType<typeof setTimeout> | null = null;
    let ready: ReturnType<typeof setTimeout> | null = null;
    const unsubscribes: Array<() => void> = [];
    const finish = () => {
      done = true;
      if (connecting) clearTimeout(connecting);
      if (ready) clearTimeout(ready);
      for (const unsubscribe of unsubscribes) unsubscribe();
      signal.removeEventListener("abort", abort);
    };
    const settle = (route: VoiceRoute | "changed") => {
      if (done) return;
      finish();
      resolve(route);
    };
    const abort = () => {
      if (done) return;
      finish();
      reject(signal.reason);
    };
    const evaluate = () => {
      if (done) return;
      const route = registry.get(voiceRouteAtom);
      if (registry.get(voiceGrantAtom) !== grant || !route) return settle("changed");
      if (route.transcriber) return settle({ transcriber: route.transcriber });
      const environment = registry.get(presentation);
      if (!environment) {
        // Environments load from storage at launch; "no longer paired" waits for that.
        if (registry.get(environmentCatalog.catalogValueAtom).isReady)
          settle({ problem: { kind: "unpaired" } });
        return;
      }
      const label = environment.entry.target.label;
      const phase = environment.connection.phase;
      if (phase === "connected") {
        // The connecting wait is over; a late connection still gets its full time to get ready.
        if (connecting) clearTimeout(connecting);
        connecting = null;
        ready ??= setTimeout(
          () => settle({ problem: { kind: "unable", label } }),
          VOICE_ROUTE_READY_WAIT_MS,
        );
        return;
      }
      if (ready) clearTimeout(ready);
      ready = null;
      if (phase === "connecting" || phase === "reconnecting") {
        connecting ??= setTimeout(
          () => settle({ problem: { kind: "disconnected", label } }),
          VOICE_ROUTE_CONNECTING_WAIT_MS,
        );
        return;
      }
      settle({ problem: { kind: "disconnected", label } });
    };
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    // Subscribing builds the atom, which can settle this wait before its unsubscribe is known.
    const watch = (unsubscribe: () => void) => {
      if (done) unsubscribe();
      else unsubscribes.push(unsubscribe);
    };
    watch(registry.subscribe(voiceRouteAtom, evaluate));
    watch(registry.subscribe(voiceGrantAtom, evaluate));
    watch(registry.subscribe(presentation, evaluate));
    watch(registry.subscribe(environmentCatalog.catalogValueAtom, evaluate));
    evaluate();
  });
}

function voiceTranscriberSources(
  registry: AtomRegistry.AtomRegistry,
  readingRoute: { count: number },
): VoiceTranscriberSources {
  return {
    route: async (signal) => {
      readingRoute.count += 1;
      try {
        await waitForAtom(registry, voiceGrantLoadedAtom, (loaded) => loaded || undefined, signal);
        for (;;) {
          const grant = registry.get(voiceGrantAtom);
          if (!grant) return null;
          const route = await waitForVoiceRoute(registry, grant, signal);
          if (route !== "changed") return route;
        }
      } finally {
        readingRoute.count -= 1;
      }
    },
    deviceMethod: async (signal) => {
      const preferences = await waitForAtom(
        registry,
        mobilePreferencesAtom,
        (result) =>
          AsyncResult.isSuccess(result)
            ? result.value
            : AsyncResult.isFailure(result)
              ? null
              : undefined,
        signal,
      );
      return deviceVoiceMethod(preferences?.deviceVoiceModelId);
    },
    parakeet: () => registry.get(parakeetStateAtom),
    parakeetTranscriber: () => parakeetModel?.transcriber() ?? null,
    systemTranscriber: (signal) =>
      waitForAtom(
        registry,
        localVoiceTranscriberAtom,
        (transcriber) => (transcriber === "checking" ? undefined : transcriber),
        signal,
      ),
  };
}

/**
 * The app has one microphone and one dictation at a time, so the session
 * lives for the registry's lifetime rather than any screen's.
 */
export const voiceInputAtom = Atom.make((get) => {
  const registry = get.registry;
  // Mounted so the recorder can read known microphones synchronously.
  get.mount(mobilePreferencesAtom);
  const audioLevels = makeMutable<ReadonlyArray<number>>(
    Array<number>(VOICE_WAVEFORM_SAMPLE_COUNT).fill(0),
  );
  let keepAwakeSequence = 0;
  let audioToken: ReturnType<typeof acquireAudioSession> | null = null;
  let recordingMicrophoneOrder: ReadonlyArray<MicrophoneEntry> | null = null;
  const permission = createVoiceRecordingPermission(() => {
    void session.controller.appMovedToBackground();
  });
  const recorder = createLazyVoiceRecorder({
    getDestination: () =>
      session.getSnapshot().rawAudio || registry.get(voiceRouteAtom) !== null
        ? "environment"
        : "local",
    create: (destination) =>
      destination === "local"
        ? createVoiceRecorder(VOICE_RECORDING_OPTIONS)
        : new AudioModule.AudioRecorder(VOICE_RECORDING_OPTIONS),
    onStatus: (status: RecordingStatus) => {
      session.controller.handleRecorderStatus({
        isFinished: status.isFinished,
        hasError: status.hasError || status.mediaServicesDidReset === true,
        error: status.error,
        url: status.url,
      });
    },
    selectInput: (inputs) => {
      const known = recordingMicrophoneOrder;
      if (!known) return null;
      const order = rememberMicrophones(known, inputs);
      if (order !== known) {
        void runAtomCommand(registry, saveMobilePreferences, {
          transform: (current) => ({
            microphones: rememberMicrophones(deviceMicrophoneOrder(current.microphones), inputs),
          }),
        });
      }
      return preferredMicrophoneInput(inputs, order);
    },
  });
  const readingRoute = { count: 0 };
  const sources = voiceTranscriberSources(registry, readingRoute);
  const session: VoiceInputSession = new VoiceInputSession({
    recorder,
    canStart: (rawAudio) =>
      rawAudio ? registry.get(rawAudioChoiceAtom) === true : registry.get(voiceInputAvailableAtom),
    getTranscriber: ({ signal }) => resolveVoiceTranscriber(sources, signal),
    requestPermission: permission.requestPermission,
    configureRecording: async () => {
      const token = acquireAudioSession("recording");
      audioToken = token;
      try {
        const current = registry.get(mobilePreferencesAtom);
        const preferences = AsyncResult.isSuccess(current)
          ? current.value
          : await Effect.runPromise(
              AtomRegistry.getResult(registry, mobilePreferencesAtom).pipe(
                Effect.orElseSucceed(() => null),
              ),
            );
        recordingMicrophoneOrder = preferences
          ? deviceMicrophoneOrder(preferences.microphones)
          : null;
        const builtInMicFirst =
          Platform.OS === "ios" && recordingMicrophoneOrder?.[0]?.kind === "builtIn";
        // iOS doNotMix adds ~800 ms to AVAudioSession.setActive(true) even when idle.
        await activateAudioSession(token, {
          allowBluetoothRecording: !builtInMicFirst,
          mixWithOthers: Platform.OS === "ios",
        });
      } catch (error) {
        await releaseAudioSession(token).catch(() => {});
        throw error;
      }
    },
    releaseRecording: async () => {
      if (audioToken) await releaseAudioSession(audioToken);
      audioToken = null;
    },
    deleteRecording: (uri) => new File(uri).delete(),
    sampleRecording: () => {
      const status = recorder.getStatus();
      return status?.isRecording
        ? { durationMillis: status.durationMillis, metering: status.metering }
        : null;
    },
    publishAudioLevels: (levels) => audioLevels.set(levels),
    keepAwake: () => keepScreenAwake(`voice-input:${++keepAwakeSequence}`),
  });
  // A tap that is reading the route sees this change itself (it may be waiting for it). Any other
  // dictation chose its transcriber from the old route and is stale.
  get.subscribe(voiceRouteAtom, () => {
    if (readingRoute.count === 0 && !session.getSnapshot().rawAudio) session.controller.cancel();
  });
  get.subscribe(rawAudioChoiceAtom, (enabled) => {
    const { rawAudio, state } = session.getSnapshot();
    if (!enabled && rawAudio && (state.phase === "preparing" || state.phase === "error")) {
      session.controller.cancel();
    }
  });
  get.subscribe(voiceInputAvailableAtom, (available) => {
    if (
      !available &&
      !session.getSnapshot().rawAudio &&
      session.controller.currentState.phase === "preparing"
    ) {
      session.controller.cancel();
    }
  });
  get.addFinalizer(() => {
    permission.dispose();
    session.dispose();
    recorder.release();
  });
  return { session, audioLevels };
}).pipe(Atom.keepAlive, Atom.withLabel("mobile:voice-input"));

export function useGlobalVoiceInput() {
  const { session, audioLevels } = useAtomValue(voiceInputAtom);
  const isTranscriberAvailable = useAtomValue(voiceInputAvailableAtom);
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const m = useMessages();
  return {
    ...snapshot,
    state: resolveVoiceInputState(snapshot.state, m),
    ownerFocused: snapshot.ownerKey !== null && snapshot.focusedOwners.has(snapshot.ownerKey),
    isAvailable: isTranscriberAvailable,
    canRetry: !snapshot.rawAudio && isTranscriberAvailable,
    audioLevels,
    isBusy: voiceInputBlocksSubmission(snapshot.state),
    session,
    stop: () => session.controller.stop(),
    cancel: useCallback(() => {
      if (snapshot.state.phase === "error" && session.getSnapshot().state !== snapshot.state)
        return;
      session.cancel(snapshot.ownerKey);
    }, [session, snapshot.ownerKey, snapshot.state]),
  };
}
