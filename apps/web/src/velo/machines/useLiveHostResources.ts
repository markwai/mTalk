import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, HostResourcesSnapshot } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useSyncExternalStore } from "react";

import { serverEnvironment } from "../../state/server";

const IDLE_HOST_RESOURCES_ATOM = Atom.make(
  AsyncResult.initial<HostResourcesSnapshot, never>(),
).pipe(Atom.withLabel("thread-details:fleet-machines:idle"));

function subscribeDocumentVisibility(onStoreChange: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onStoreChange);
  return () => document.removeEventListener("visibilitychange", onStoreChange);
}

function readDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

const readServerDocumentVisible = () => true;

export function useDocumentVisible(): boolean {
  return useSyncExternalStore(
    subscribeDocumentVisibility,
    readDocumentVisible,
    readServerDocumentVisible,
  );
}

/**
 * The machine's reading while `active && connected`. Leaving the query drops its cached sample
 * (`idleTtlMs: 0`), so a reconnect always starts from a fresh read, never a held one.
 */
export function useLiveHostResources(
  environmentId: EnvironmentId,
  options: { readonly active: boolean; readonly connected: boolean },
): HostResourcesSnapshot | null {
  const result = useAtomValue(
    options.active && options.connected
      ? serverEnvironment.liveHostResources({ environmentId, input: {} })
      : IDLE_HOST_RESOURCES_ATOM,
  );
  return result._tag === "Success" ? result.value : null;
}
