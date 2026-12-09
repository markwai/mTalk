import { useAtomValue } from "@effect/atom-react";
import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import { useProjectFileCopies } from "../../lib/addProjectToMachine";
import { buildProjectParity } from "@t3tools/client-runtime/mtalk/projectParity";
import { Atom } from "effect/reactivity";
import { useSettingsProjectGroups } from "../../components/settings/useSettingsProjectGroups";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { environmentProjectClonesAtom } from "../../state/projectClones";
import { environmentShell } from "../../state/shell";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { environmentSession, sessionHasScope } from "../../state/session";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";

const machineState = environmentAtomList("project-parity-machines", (id) =>
  Atom.make((get) => ({
    hasSnapshot: get(environmentShell.hasSnapshotAtom(id)),
    canClone:
      get(sourceControlEnvironment.startProjectClone.permissionAtom(id)) &&
      sessionHasScope(get(environmentSession.sessionStateAtom(id)), AuthOrchestrationOperateScope),
    clones: get(environmentProjectClonesAtom(id)),
  })),
);

export function useProjectParity() {
  const groups = useSettingsProjectGroups();
  const { environments } = useEnvironments();
  const primaryId = usePrimaryEnvironmentId();
  const machines = environments
    .filter((environment) => environment.entry.enabled)
    .toSorted((a, b) =>
      a.environmentId === primaryId
        ? -1
        : b.environmentId === primaryId
          ? 1
          : a.label.localeCompare(b.label),
    );
  const states = useAtomValue(
    machineState(environmentIdsKey(machines.map((machine) => machine.environmentId))),
  );
  const copies = useProjectFileCopies();
  const model = buildProjectParity(
    groups,
    machines.map((machine, index) => ({
      environmentId: machine.environmentId,
      connected: machine.connection.phase === "connected",
      hasSnapshot: states[index]?.hasSnapshot ?? false,
      canClone: states[index]?.canClone ?? false,
      supportsClone: machine.serverConfig?.environment.capabilities?.projectCloneTracking === true,
    })),
    machines.flatMap((machine, index) =>
      (states[index]?.clones ?? []).map((snapshot) => ({
        environmentId: machine.environmentId,
        snapshot,
        copyingFiles:
          copies[
            scopedProjectKey({
              environmentId: machine.environmentId,
              projectId: snapshot.projectId,
            })
          ]?.phase === "copying",
      })),
    ),
  );
  return { ...model, machines };
}
