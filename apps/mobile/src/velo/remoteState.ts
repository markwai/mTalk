import { createVeloRemoteEnvironmentAtoms } from "@t3tools/client-runtime/velo/remote";

import { connectionAtomRuntime } from "../connection/runtime";

export const veloRemoteEnvironment = createVeloRemoteEnvironmentAtoms(connectionAtomRuntime);
