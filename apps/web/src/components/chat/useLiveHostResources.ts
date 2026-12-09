import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, HostResourcesSnapshot } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState, useSyncExternalStore } from "react";

import { serverEnvironment } from "../../state/server";

const IDLE_HOST_RESOURCES_ATOM = Atom.make(
  AsyncResult.initial<HostResourcesSnapshot, never>(),
).pipe(Atom.withLabel("thread-details:machine-load:idle"));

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
 * Polls live host resources while `active && connected` and hides any pre-disconnect sample
 * until a newer reading arrives after reconnect.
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
  const sample = result._tag === "Success" ? result.value : null;
  const [tracked, setTracked] = useState<{
    readonly environmentId: EnvironmentId;
    readonly last: HostResourcesSnapshot | null;
    readonly stale: HostResourcesSnapshot | null;
  }>({ environmentId, last: null, stale: null });

  const sameEnv = tracked.environmentId === environmentId;
  const last = sameEnv ? tracked.last : null;
  const stale = sameEnv ? tracked.stale : null;
  const nextLast = options.connected && sample !== null ? sample : last;
  const sampleToStale = sample ?? nextLast;
  const nextStale = !options.connected && sampleToStale !== null ? sampleToStale : stale;

  if (!sameEnv || nextLast !== last || nextStale !== stale) {
    setTracked({ environmentId, last: nextLast, stale: nextStale });
  }

  return options.connected && sample !== null && sample !== nextStale ? sample : null;
}
