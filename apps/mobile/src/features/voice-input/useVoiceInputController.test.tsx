import {
  voiceInputBlocksSubmission,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import { act, useEffect, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  session: null as import("./voiceInputSession").VoiceInputSession | null,
}));

vi.mock("@react-navigation/native", () => ({
  StackActions: { pop: () => ({}), push: () => ({}) },
  useFocusEffect: (callback: () => void | (() => void)) => useEffect(callback, [callback]),
  useRoute: () => ({ key: "thread", name: "Thread", params: undefined }),
}));
vi.mock("../../lib/rootNavigation", () => ({
  rootNavigationRef: { getRootState: () => undefined, dispatch: () => {} },
}));
vi.mock("./voiceDestination", async () => {
  const { Atom } = await import("effect/reactivity");
  return { prewarmVoiceDestination: () => {}, voicePrewarmConnectionAtom: Atom.make(null) };
});
vi.mock("./VoiceInputProvider", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    voiceInputAvailableAtom: Atom.make(true),
    useGlobalVoiceInput: () => {
      const session = harness.session!;
      const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
      return {
        ...snapshot,
        ownerFocused: snapshot.ownerKey !== null && snapshot.focusedOwners.has(snapshot.ownerKey),
        isAvailable: true,
        isBusy: voiceInputBlocksSubmission(snapshot.state),
        session,
        stop: () => session.controller.stop(),
        cancel: () => session.cancel(snapshot.ownerKey),
      };
    },
  };
});

import { useVoiceInputController } from "./useVoiceInputController";
import { VoiceInputSession } from "./voiceInputSession";

function Composer(props: {
  readonly hidden: boolean;
  readonly ownerKey?: string;
  readonly onRender?: (voice: ReturnType<typeof useVoiceInputController>) => void;
}) {
  const voice = useVoiceInputController({
    ownerKey: props.ownerKey ?? "thread-1",
    label: "Thread",
    readDraftMessage: () => "",
    selection: { start: 0, end: 0 },
    hidden: props.hidden,
    onChangeDraftMessage: () => {},
    onChangeSelection: () => {},
  });
  props.onRender?.(voice);
  return null;
}

const idlePrepare: VoiceTranscriber["prepare"] = async () => ({
  locale: "en-US",
  transcribe: async () => "",
});

function setup(prepare = idlePrepare) {
  const session = new VoiceInputSession({
    recorder: {
      uri: "file:///voice.m4a",
      prepareToRecordAsync: async () => {},
      record: () => {},
      stop: async () => {},
    },
    canStart: () => true,
    getTranscriber: () => ({ prepare }),
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => {},
    deleteRecording: () => {},
    sampleRecording: () => null,
    publishAudioLevels: () => {},
    keepAwake: () => () => {},
  });
  harness.session = session;
  const root = createRoot(document.createElement("div"));
  return {
    session,
    renderTwo: (onRender: (owner: string, busyElsewhere: boolean) => void) =>
      act(() =>
        root.render(
          <>
            {["thread-1", "thread-2"].map((owner) => (
              <Composer
                key={owner}
                hidden={false}
                ownerKey={owner}
                onRender={(voice) => onRender(owner, voice.busyElsewhere)}
              />
            ))}
          </>,
        ),
      ),
    [Symbol.dispose]: () => {
      act(() => root.unmount());
      session.dispose();
    },
  };
}

// B4: one microphone, one dictation; other text boxes keep a dimmed mic instead of losing it.
it("dims the mic in other text boxes while one is dictating", async () => {
  const preparing = Promise.withResolvers<never>();
  using voice = setup(() => preparing.promise);
  const busyElsewhere = new Map<string, boolean>();
  const render = () => voice.renderTwo((owner, busy) => busyElsewhere.set(owner, busy));

  render();
  expect(Object.fromEntries(busyElsewhere)).toEqual({ "thread-1": false, "thread-2": false });

  const start = voice.session.start({
    ownerKey: "thread-2",
    readDraft: () => ({ ownerKey: "thread-2", text: "", selection: { start: 0, end: 0 } }),
    commitDraft: () => {},
  });
  render();
  expect(Object.fromEntries(busyElsewhere)).toEqual({ "thread-1": true, "thread-2": false });

  voice.session.controller.cancel();
  await start;
  render();
  expect(Object.fromEntries(busyElsewhere)).toEqual({ "thread-1": false, "thread-2": false });
});
