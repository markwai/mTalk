import {
  createMtalkFleetEnvironmentAtoms,
  searchHostWriter,
} from "@t3tools/client-runtime/mtalk/fleet";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "../state/presentation";

export const mtalkFleetEnvironment = createMtalkFleetEnvironmentAtoms(connectionAtomRuntime);

export const fleetClonePreviewsAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    if (key === "") return [];
    const parsed = JSON.parse(key) as {
      readonly ids: ReadonlyArray<EnvironmentId>;
      readonly repository: string;
      readonly remoteUrl: string;
    };
    return parsed.ids.map((environmentId) =>
      get(
        mtalkFleetEnvironment.previewClone({
          environmentId,
          input: { repository: parsed.repository, remoteUrl: parsed.remoteUrl },
        }),
      ),
    );
  }).pipe(Atom.withLabel(`mtalk:fleet:clone-previews:${key}`)),
);

/** A connected Mac that can save the fleet's search host for this device. */
export const searchHostWriterAtom = Atom.make((get) =>
  searchHostWriter(get(environmentPresentations.presentationsAtom), (id) =>
    get(mtalkFleetEnvironment.setSearchHost.permissionAtom(id)),
  ),
);
