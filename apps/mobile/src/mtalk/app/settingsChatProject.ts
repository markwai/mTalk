import { findMtalkAppProject } from "@t3tools/client-runtime/mtalk/app";

import { useSettingsEnvironmentFilter } from "../../features/settings/settings-environment-filter";
import { useProjects } from "../../state/entities";

/** Your mTalk App on the first machine Settings is showing that has it. */
export function useSettingsChatProject() {
  const projects = useProjects();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  for (const target of selectedTargets) {
    const project = findMtalkAppProject(projects, target.environmentId);
    if (project !== null) return project;
  }
  return null;
}
