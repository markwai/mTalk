import { createVeloAppEnvironmentAtoms } from "@t3tools/client-runtime/velo/app";

import { connectionAtomRuntime } from "../../connection/runtime";

export const veloAppEnvironment = createVeloAppEnvironmentAtoms(connectionAtomRuntime);
