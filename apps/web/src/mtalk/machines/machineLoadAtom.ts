import { createMachineLoadAtoms } from "@t3tools/client-runtime/mtalk/fleetMachines";

import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";

export const machineLoad = createMachineLoadAtoms({
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  environmentThreadsAtom: environmentThreadShells.environmentThreadsAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});
