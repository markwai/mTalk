import { findMtalkAppProject } from "@t3tools/client-runtime/mtalk/app";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";

import { useSettingsEnvironmentFilter } from "../../features/settings/settings-environment-filter";
import { useProjects } from "../../state/entities";

export interface SettingsChatTarget<P> {
  readonly environmentId: EnvironmentId;
  readonly project: P;
  /** The machine's name, so every Your mTalk App row says which machine it acts on. */
  readonly label: string;
}

/** Your mTalk App on each machine Settings is showing, in Settings' order. */
export function settingsChatTargets<
  P extends { readonly id: ProjectId; readonly environmentId: EnvironmentId },
>(
  projects: ReadonlyArray<P>,
  machines: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>,
): ReadonlyArray<SettingsChatTarget<P>> {
  return machines.flatMap((machine) => {
    const project = findMtalkAppProject(projects, machine.environmentId);
    return project === null
      ? []
      : [{ environmentId: machine.environmentId, project, label: machine.label }];
  });
}

export function useSettingsChatTargets() {
  const { selectedTargets } = useSettingsEnvironmentFilter();
  return settingsChatTargets(useProjects(), selectedTargets);
}
