import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { VoiceTranscriber } from "@t3tools/client-runtime/voice-input";
import { EnvironmentId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import type { VoiceGrant } from "./voiceGrantStorage";
import {
  VOICE_ROUTE_CONNECTING_WAIT_MS,
  VOICE_ROUTE_READY_WAIT_MS,
  readVoiceRoute,
  type VoiceRouteAtoms,
} from "./voiceRouteWait";
import type { VoiceRoute } from "./voiceTranscriberResolution";

const studio = EnvironmentId.make("studio");
const grant: VoiceGrant = {
  id: "grant",
  destination: { kind: "environment", environmentId: studio },
};
const mac: VoiceTranscriber = {
  prepare: async () => ({ locale: "en-US", transcribe: async () => "" }),
};
const environment = (phase: EnvironmentConnectionPhase) => ({
  entry: { target: { label: "Studio Mac" } },
  connection: { phase },
});

describe("a chosen environment", () => {
  function setup(input: {
    readonly grantLoaded?: boolean;
    readonly phase?: EnvironmentConnectionPhase | null;
    readonly catalogReady?: boolean;
  }) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const loaded = input.grantLoaded ?? true;
    const grantLoadedAtom = Atom.make(loaded);
    const grantAtom = Atom.make<VoiceGrant | null>(loaded ? grant : null);
    const routeAtom = Atom.make<{ readonly transcriber: VoiceTranscriber | null } | null>(
      loaded ? { transcriber: null } : null,
    );
    const presentationAtom = Atom.make<ReturnType<typeof environment> | null>(
      input.phase ? environment(input.phase) : null,
    );
    const catalogAtom = Atom.make({ isReady: input.catalogReady ?? true });
    const atoms: VoiceRouteAtoms = {
      grantLoaded: grantLoadedAtom,
      grant: grantAtom,
      route: routeAtom,
      presentation: () => presentationAtom,
      catalog: catalogAtom,
    };
    const registry = AtomRegistry.make();
    const controller = new AbortController();
    let settled: VoiceRoute | null | undefined;
    const route = readVoiceRoute(registry, atoms, controller.signal).then((value) => {
      settled = value;
      return value;
    });
    return {
      registry,
      route,
      grantAtom,
      grantLoadedAtom,
      routeAtom,
      presentationAtom,
      catalogAtom,
      pending: () => settled === undefined,
      connect: () => registry.set(routeAtom, { transcriber: mac }),
      async [Symbol.asyncDispose]() {
        controller.abort();
        await route.catch(() => {});
        registry.dispose();
        vi.useRealTimers();
      },
    };
  }

  it("keeps a tap made before the saved choice loads, and uses that choice", async () => {
    await using voice = setup({ grantLoaded: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(voice.pending()).toBe(true);

    voice.registry.set(voice.grantAtom, grant);
    voice.connect();
    voice.registry.set(voice.grantLoadedAtom, true);

    expect(await voice.route).toEqual({ transcriber: mac });
  });

  it("waits for an environment that is still connecting", async () => {
    await using voice = setup({ phase: "reconnecting" });
    await vi.advanceTimersByTimeAsync(VOICE_ROUTE_CONNECTING_WAIT_MS - 1);
    expect(voice.pending()).toBe(true);

    voice.registry.set(voice.presentationAtom, environment("connected"));
    voice.connect();

    expect(await voice.route).toEqual({ transcriber: mac });
  });

  it("gives an environment that connects late its full time to get ready", async () => {
    await using voice = setup({ phase: "connecting" });
    await vi.advanceTimersByTimeAsync(VOICE_ROUTE_CONNECTING_WAIT_MS - 1_000);
    voice.registry.set(voice.presentationAtom, environment("connected"));
    await vi.advanceTimersByTimeAsync(VOICE_ROUTE_READY_WAIT_MS - 1);
    expect(voice.pending()).toBe(true);

    voice.connect();

    expect(await voice.route).toEqual({ transcriber: mac });
  });

  it("follows the saved choice when it moves to another environment mid-wait", async () => {
    await using voice = setup({ phase: "connecting" });
    await vi.advanceTimersByTimeAsync(1_000);

    voice.registry.set(voice.grantAtom, { ...grant, id: "other" });
    voice.connect();
    await vi.advanceTimersByTimeAsync(VOICE_ROUTE_CONNECTING_WAIT_MS);

    expect(await voice.route).toEqual({ transcriber: mac });
  });

  it("follows the saved choice when it moves to this device mid-wait", async () => {
    await using voice = setup({ phase: "connecting" });
    await vi.advanceTimersByTimeAsync(1_000);

    voice.registry.set(voice.grantAtom, null);
    voice.registry.set(voice.routeAtom, null);
    await vi.advanceTimersByTimeAsync(VOICE_ROUTE_CONNECTING_WAIT_MS);

    expect(await voice.route).toBeNull();
  });

  it("says the environment isn't connected once the wait runs out", async () => {
    await using voice = setup({ phase: "connecting" });
    await vi.advanceTimersByTimeAsync(VOICE_ROUTE_CONNECTING_WAIT_MS);

    expect(await voice.route).toEqual({
      problem: { kind: "disconnected", label: "Studio Mac" },
    });
  });

  it("says so at once when the environment is offline", async () => {
    await using voice = setup({ phase: "offline" });

    expect(await voice.route).toEqual({
      problem: { kind: "disconnected", label: "Studio Mac" },
    });
  });

  it("says a connected environment can't transcribe only after giving it time to get ready", async () => {
    await using voice = setup({ phase: "connected" });
    await vi.advanceTimersByTimeAsync(VOICE_ROUTE_READY_WAIT_MS - 1);
    expect(voice.pending()).toBe(true);

    await vi.advanceTimersByTimeAsync(1);

    expect(await voice.route).toEqual({ problem: { kind: "unable", label: "Studio Mac" } });
  });

  it("waits for saved environments to load before saying the choice is no longer paired", async () => {
    await using voice = setup({ phase: null, catalogReady: false });
    await vi.advanceTimersByTimeAsync(VOICE_ROUTE_CONNECTING_WAIT_MS);
    expect(voice.pending()).toBe(true);

    voice.registry.set(voice.catalogAtom, { isReady: true });

    expect(await voice.route).toEqual({ problem: { kind: "unpaired" } });
  });
});
