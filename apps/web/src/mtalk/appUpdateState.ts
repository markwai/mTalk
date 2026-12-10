import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";

import { readUpdateEverythingRun } from "~/components/sidebar/updateEverythingRun";
import { appAtomRegistry } from "~/rpc/atomRegistry";

const appUpdateOwnerAtom = Atom.make<"settings" | "everything" | null>(null).pipe(Atom.keepAlive);

export function useMtalkAppUpdateBusy() {
  return useAtomValue(appUpdateOwnerAtom) !== null;
}

export function acquireMtalkAppUpdate(owner: "settings" | "everything"): (() => void) | null {
  if (appAtomRegistry.get(appUpdateOwnerAtom) !== null || readUpdateEverythingRun() !== null)
    return null;
  appAtomRegistry.set(appUpdateOwnerAtom, owner);
  return () => appAtomRegistry.set(appUpdateOwnerAtom, null);
}
