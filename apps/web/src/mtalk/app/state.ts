import { createMtalkAppEnvironmentAtoms } from "@t3tools/client-runtime/mtalk/app";

import { connectionAtomRuntime } from "../../connection/runtime";

export const mtalkAppEnvironment = createMtalkAppEnvironmentAtoms(connectionAtomRuntime);
