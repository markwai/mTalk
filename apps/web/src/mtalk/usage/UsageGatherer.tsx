import { RegistryContext } from "@effect/atom-react";
import {
  startUsageGathering,
  usageGatheringKey,
} from "@t3tools/client-runtime/mtalk/usage/gathering";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { useContext, useEffect } from "react";
import { wasRecentlyInteracted } from "../../lib/documentActivity";
import { environmentPresentations } from "../../state/presentation";
import { usageSourceAtoms } from "./state";

const gatherersAtom = Atom.make((get) =>
  usageGatheringKey(get(environmentPresentations.presentationsAtom)),
);

export function UsageGatherer() {
  const registry = useContext(RegistryContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Hold a foreground demand timer and platform listeners while this client is mounted.
  useEffect(() => {
    const clock = Effect.runSync(Clock.Clock);
    let lastInteractionAtMs = clock.currentTimeMillisUnsafe();
    return startUsageGathering({
      presentations: () => registry.get(environmentPresentations.presentationsAtom),
      foreground: () =>
        document.visibilityState === "visible" &&
        (document.hasFocus() ||
          wasRecentlyInteracted(lastInteractionAtMs, clock.currentTimeMillisUnsafe())),
      gather: async (environmentId, signal) => {
        if (!registry.get(usageSourceAtoms.gather.permissionAtom(environmentId))) return false;
        const result = await runAtomCommand(
          registry,
          usageSourceAtoms.gather,
          { environmentId, input: undefined },
          { signal, reportFailure: false, reportDefect: false },
        );
        return result._tag === "Success";
      },
      onForegroundChange: (listener) => {
        const recordInteraction = () => {
          const now = clock.currentTimeMillisUnsafe();
          const wasRecent = wasRecentlyInteracted(lastInteractionAtMs, now);
          lastInteractionAtMs = now;
          if (!wasRecent) listener();
        };
        const interactionEvents = ["pointermove", "keydown", "wheel", "touchstart"] as const;
        for (const event of interactionEvents)
          window.addEventListener(event, recordInteraction, { passive: true });
        window.addEventListener("focus", listener);
        window.addEventListener("blur", listener);
        document.addEventListener("visibilitychange", listener);
        const unsubscribe = registry.subscribe(gatherersAtom, listener);
        return () => {
          for (const event of interactionEvents)
            window.removeEventListener(event, recordInteraction);
          window.removeEventListener("focus", listener);
          window.removeEventListener("blur", listener);
          document.removeEventListener("visibilitychange", listener);
          unsubscribe();
        };
      },
    });
  }, [registry]);
  return null;
}
