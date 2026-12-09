import { Atom } from "effect/reactivity";
import { type EnvironmentId } from "@t3tools/contracts";
import { createSourceControlEnvironmentAtoms } from "@t3tools/client-runtime/state/source-control";

import { connectionAtomRuntime } from "../connection/runtime";

const atoms = createSourceControlEnvironmentAtoms(connectionAtomRuntime);
const projectClones = Atom.family((environmentId: EnvironmentId) =>
  atoms.projectClones({ environmentId, input: {} }).pipe(Atom.setIdleTTL(0)),
);

export const sourceControlEnvironment = {
  ...atoms,
  // Clone streams end with their last mounted mobile consumer, including Settings.
  projectClones: ({ environmentId }: Parameters<typeof atoms.projectClones>[0]) =>
    projectClones(environmentId),
};
