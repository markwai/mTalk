import { part, plural, useGT } from "gt-react-native";
import { View } from "react-native";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import { AppText as Text } from "../../components/ui/AppText";
import { ProjectParityActions, ProjectParityHelp, parityStateLabel } from "./ProjectParityStatus";
import type { MobileProjectParity } from "./useProjectParity";

export function ProjectParityCheckoutCount({
  count,
  missing,
}: {
  readonly count: number;
  readonly missing: number;
}) {
  const gt = useGT();
  return (
    <Text className="text-sm text-foreground-muted">
      {missing > 0
        ? gt`${plural({ count }, { one: part`${{ count }} checkout`, other: part`${{ count }} checkouts` })} · ${plural({ missing }, { one: part`not on ${{ missing }} machine`, other: part`not on ${{ missing }} machines` })}`
        : gt`${plural({ count }, { one: part`${{ count }} checkout`, other: part`${{ count }} checkouts` })}`}
    </Text>
  );
}

export function ProjectParityCheckouts({
  parity,
  projectKey,
  members,
}: {
  readonly parity: MobileProjectParity;
  readonly projectKey: string;
  readonly members: readonly EnvironmentProject[];
}) {
  const gt = useGT();
  const row = parity.rows.find((entry) => entry.group.key === projectKey);
  if (!row || row.group.isScratch) return null;
  return parity.machines.map((machine) => {
    const state = row.states.get(machine.environmentId);
    if (!state) return null;
    const extra =
      "projects" in state
        ? state.projects.filter(
            (project) =>
              !members.some(
                (member) =>
                  member.environmentId === project.environmentId && member.id === project.id,
              ),
          )
        : [];
    if (state.kind === "present" && extra.length === 0) return null;
    return (
      <View
        key={machine.environmentId}
        className={
          state.kind === "offline"
            ? "gap-2 border-t border-border-subtle p-4 opacity-50"
            : "gap-2 border-t border-border-subtle p-4"
        }
      >
        <Text className="text-base font-t3-medium text-foreground">{machine.label}</Text>
        {state.kind === "missing" ? (
          <Text className="text-sm text-foreground-muted">{gt`Not on this machine`}</Text>
        ) : null}
        <Text className="text-sm text-foreground-muted">
          {parityStateLabel(state, machine.label, gt)}
        </Text>
        {extra.map((project) => (
          <Text key={project.id} className="text-sm text-foreground-muted" selectable>
            {project.workspaceRoot}
          </Text>
        ))}
        <ProjectParityHelp state={state} />
        <ProjectParityActions state={state} machine={machine} row={row} detailed />
      </View>
    );
  });
}
