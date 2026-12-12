import { createCodexFleetAtoms } from "@t3tools/client-runtime/mtalk/usage/codexFleet";
import { environmentSession } from "../../state/session";
import { createUsageAccountOrderAtom } from "@t3tools/client-runtime/mtalk/usage/atoms";
import { serverEnvironment } from "../../state/server";
import { usageHostWriter } from "@t3tools/client-runtime/mtalk/usage/host";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { Atom } from "effect/reactivity";
import { environmentPresentations } from "../../state/presentation";
import { createUsageSourceAtoms } from "@t3tools/client-runtime/mtalk/usage/atoms";
import { connectionAtomRuntime } from "../../connection/runtime";
export const usageSourceAtoms = createUsageSourceAtoms(connectionAtomRuntime);

export const codexFleetAtom = createCodexFleetAtoms(
  usageSourceAtoms,
  environmentPresentations.presentationsAtom,
);

export const usageHostWriterAtom = Atom.make((get) =>
  usageHostWriter(
    get(environmentPresentations.presentationsAtom),
    (id) => get(usageSourceAtoms.setHost.permissionAtom(id)),
    get(primaryEnvironmentIdAtom),
  ),
);

export const usageAccountOrderAtom = createUsageAccountOrderAtom({
  presentations: environmentPresentations.presentationsAtom,
  settings: serverEnvironment.settingsValueAtom,
  session: environmentSession.sessionStateAtom,
});
