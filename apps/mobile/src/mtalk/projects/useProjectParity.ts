import { useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import { buildProjectParity } from "@t3tools/client-runtime/mtalk/projectParity";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { useSettingsEnvironmentFilter } from "../../features/settings/settings-environment-filter";
import { useEnvironments } from "../../state/environments";
import { environmentProjectCloneListAtom } from "../../state/projectClones";
import { environmentSession, sessionHasScope } from "../../state/session";
import { environmentShell } from "../../state/shell";
import { sourceControlEnvironment } from "../../state/sourceControl";

const machineStates = Atom.family((key: string) =>
  Atom.make((get) =>
    (key ? (key.split("\n") as EnvironmentId[]) : []).map((id) => ({
      hasSnapshot: get(environmentShell.hasSnapshotAtom(id)),
      canClone:
        get(sourceControlEnvironment.startProjectClone.permissionAtom(id)) &&
        sessionHasScope(
          get(environmentSession.sessionStateAtom(id)),
          AuthOrchestrationOperateScope,
        ),
    })),
  ),
);

const cloneStates = Atom.family((key: string) =>
  Atom.make((get) =>
    (key ? (key.split("\n") as EnvironmentId[]) : []).map((id) =>
      get(environmentProjectCloneListAtom(id)),
    ),
  ),
);

export function useProjectParity() {
  const focused = useIsFocused();
  const { projectGroups } = useSettingsEnvironmentFilter();
  const { environments } = useEnvironments();
  const machines = environments
    .filter((machine) => machine.entry.enabled)
    .sort(
      (a, b) =>
        Number(b.connection.phase === "connected") - Number(a.connection.phase === "connected") ||
        a.label.localeCompare(b.label),
    );
  const key = machines.map((machine) => machine.environmentId).join("\n");
  const states = useAtomValue(machineStates(key));
  const clones = useAtomValue(cloneStates(focused ? key : ""));
  const model = buildProjectParity(
    projectGroups.map((group) => ({
      ...group,
      projectKey: group.key,
      isScratch: group.representative.isScratch,
      memberProjects: group.members.map((member) => member.project),
    })),
    machines.map((machine, index) => ({
      environmentId: machine.environmentId,
      connected: machine.connection.phase === "connected",
      hasSnapshot: states[index]?.hasSnapshot ?? false,
      canClone: states[index]?.canClone ?? false,
      supportsClone: machine.serverConfig
        ? machine.serverConfig.environment.capabilities.projectCloneTracking === true
        : undefined,
    })),
    machines.flatMap((machine, index) =>
      (clones[index] ?? []).map((snapshot) => ({
        environmentId: machine.environmentId,
        snapshot,
      })),
    ),
  );
  return { ...model, machines };
}

export type MobileProjectParity = ReturnType<typeof useProjectParity>;
export type MobileParityRow = MobileProjectParity["rows"][number];
