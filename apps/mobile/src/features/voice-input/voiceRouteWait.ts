import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { VoiceTranscriber } from "@t3tools/client-runtime/voice-input";
import type { EnvironmentId } from "@t3tools/contracts";
import type { Atom, AtomRegistry } from "effect/reactivity";

import type { VoiceGrant } from "./voiceGrantStorage";
import type { VoiceRoute } from "./voiceTranscriberResolution";

/** How long a tap waits for a chosen environment that is still connecting, or connected but not ready. */
export const VOICE_ROUTE_CONNECTING_WAIT_MS = 10_000;
export const VOICE_ROUTE_READY_WAIT_MS = 3_000;

export type VoiceRouteAtoms = {
  readonly grantLoaded: Atom.Atom<boolean>;
  readonly grant: Atom.Atom<VoiceGrant | null>;
  readonly route: Atom.Atom<{ readonly transcriber: VoiceTranscriber | null } | null>;
  readonly presentation: (environmentId: EnvironmentId) => Atom.Atom<{
    readonly entry: { readonly target: { readonly label: string } };
    readonly connection: { readonly phase: EnvironmentConnectionPhase };
  } | null>;
  readonly catalog: Atom.Atom<{ readonly isReady: boolean }>;
};

/** Resolves with the first value `select` accepts, re-reading the atom as it changes. */
export function waitForAtom<A, B>(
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

/**
 * The chosen environment's transcriber, or why it can't be used. A connection that is still
 * coming up is waited for rather than reported as broken; that wait is never a fallback (D1).
 * "changed" means the saved choice moved while waiting and the caller should read it again.
 */
function waitForChosenRoute(
  registry: AtomRegistry.AtomRegistry,
  atoms: VoiceRouteAtoms,
  grant: VoiceGrant,
  signal: AbortSignal,
): Promise<VoiceRoute | "changed"> {
  const presentation = atoms.presentation(grant.destination.environmentId);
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
      const route = registry.get(atoms.route);
      if (registry.get(atoms.grant) !== grant || !route) return settle("changed");
      if (route.transcriber) return settle({ transcriber: route.transcriber });
      const environment = registry.get(presentation);
      if (!environment) {
        // Environments load from storage at launch; "no longer paired" waits for that.
        if (registry.get(atoms.catalog).isReady) settle({ problem: { kind: "unpaired" } });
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
    watch(registry.subscribe(atoms.route, evaluate));
    watch(registry.subscribe(atoms.grant, evaluate));
    watch(registry.subscribe(presentation, evaluate));
    watch(registry.subscribe(atoms.catalog, evaluate));
    evaluate();
  });
}

/** The saved choice's route once it has loaded, or null for this device. */
export async function readVoiceRoute(
  registry: AtomRegistry.AtomRegistry,
  atoms: VoiceRouteAtoms,
  signal: AbortSignal,
): Promise<VoiceRoute | null> {
  await waitForAtom(registry, atoms.grantLoaded, (loaded) => loaded || undefined, signal);
  for (;;) {
    const grant = registry.get(atoms.grant);
    if (!grant) return null;
    const route = await waitForChosenRoute(registry, atoms, grant, signal);
    if (route !== "changed") return route;
  }
}
