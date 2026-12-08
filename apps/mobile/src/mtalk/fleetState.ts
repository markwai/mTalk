import { createMtalkFleetEnvironmentAtoms } from "@t3tools/client-runtime/mtalk/fleet";
import { usageHostWriter } from "@t3tools/client-runtime/mtalk/usage/host";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "../state/presentation";

export const mtalkFleetEnvironment = createMtalkFleetEnvironmentAtoms(connectionAtomRuntime);

/** A connected Mac that can save the fleet's search host for this device. */
export const searchHostWriterAtom = Atom.make((get) =>
  usageHostWriter(get(environmentPresentations.presentationsAtom), (id) =>
    get(mtalkFleetEnvironment.setSearchHost.permissionAtom(id)),
  ),
);
