import { RegistryContext } from "@effect/atom-react";
import { startUsageGathering } from "@t3tools/client-runtime/mtalk/usage/gathering";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useContext, useEffect } from "react";
import { AppState } from "react-native";
import { environmentPresentations } from "../../state/presentation";
import { usageSourceAtoms } from "./state";

export function UsageGatherer() {
  const registry = useContext(RegistryContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Hold a foreground demand timer and native lifecycle listeners while this client is mounted.
  useEffect(
    () =>
      startUsageGathering({
        presentations: () => registry.get(environmentPresentations.presentationsWithProvidersAtom),
        foreground: () =>
          AppState.currentState === "active" || AppState.currentState === "inactive",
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
          const subscription = AppState.addEventListener("change", listener);
          const unsubscribe = registry.subscribe(
            environmentPresentations.presentationsWithProvidersAtom,
            listener,
          );
          return () => {
            subscription.remove();
            unsubscribe();
          };
        },
      }),
    [registry],
  );
  return null;
}
