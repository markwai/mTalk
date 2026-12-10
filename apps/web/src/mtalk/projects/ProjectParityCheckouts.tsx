import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ProjectParityState } from "@t3tools/client-runtime/mtalk/projectParity";
import { useGT } from "gt-react";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import type { EnvironmentPresentation } from "../../state/environments";
import { EnvironmentName } from "../../components/EnvironmentName";
import { SettingsRow } from "../../components/settings/settingsLayout";
import { useProjectFileCopy } from "../../lib/addProjectToMachine";
import { ProjectParityCell } from "./ProjectParityCell";
import { useProjectParity } from "./useProjectParity";

export function ProjectParityCheckouts({ group }: { group: SidebarProjectSnapshot }) {
  const { rows, machines } = useProjectParity();
  const row = rows.find((candidate) => candidate.group.projectKey === group.projectKey);
  if (!row || group.isScratch) return null;
  return machines.map((machine) => {
    const state = row.states.get(machine.environmentId);
    return state ? (
      <MachineCheckout
        key={machine.environmentId}
        state={state}
        group={group}
        machine={machine}
        machines={machines}
      />
    ) : null;
  });
}

function MachineCheckout({
  state,
  group,
  machine,
  machines,
}: {
  state: ProjectParityState;
  group: SidebarProjectSnapshot;
  machine: EnvironmentPresentation;
  machines: readonly EnvironmentPresentation[];
}) {
  const gt = useGT();
  const clone = "clone" in state ? state.clone : null;
  const copy = useProjectFileCopy(
    clone ? scopeProjectRef(machine.environmentId, clone.snapshot.projectId) : null,
  );
  const extra =
    "projects" in state
      ? state.projects.filter(
          (project) =>
            !group.memberProjects.some(
              (member) =>
                member.id === project.id && member.environmentId === project.environmentId,
            ),
        )
      : [];
  const present =
    state.kind === "present" || (state.kind === "offline" && state.projects.length > 0);
  if (present && extra.length === 0 && !copy) return null;
  const description = present
    ? (extra.length > 0 ? extra : state.projects)
        .map((project) => project.workspaceRoot)
        .join(" · ")
    : state.kind === "unknown"
      ? gt`Checking…`
      : gt`Not on this machine`;
  return (
    <SettingsRow
      title={<EnvironmentName environmentId={machine.environmentId} label={machine.label} />}
      description={description}
      control={
        <ProjectParityCell
          state={state}
          group={group}
          machine={machine}
          machines={machines}
          detailed
        />
      }
    />
  );
}
