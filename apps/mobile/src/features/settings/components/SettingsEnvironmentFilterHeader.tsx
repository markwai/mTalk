import { Platform } from "react-native";
import { useGT, plural, part } from "gt-react-native";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts";

import type { AppBarMenu } from "../../../components/ui/AppBar.types";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../../components/EnvironmentMachineSymbol";
import { useSettingsEnvironmentFilter } from "../settings-environment-filter";

/** The settings scope filter, as an `AppBar` menu. */
export function useSettingsEnvironmentMenu(page?: "projects"): AppBarMenu {
  const gt = useGT();
  const {
    environments,
    projectGroups,
    availableTargets,
    selectedTargets,
    selectedIds,
    selectAll,
    toggleEnvironment,
    selectableProjectGroups,
    selectedProjectKey,
    selectProject,
  } = useSettingsEnvironmentFilter();
  const showOffline = Platform.OS === "ios" && page === "projects";
  const project =
    showOffline && selectedProjectKey !== null
      ? projectGroups.find((group) => group.key === selectedProjectKey)
      : undefined;
  const offline = showOffline
    ? environments.filter(
        (entry) =>
          !availableTargets.some((target) => target.environmentId === entry.environmentId) &&
          (selectedIds?.has(entry.environmentId) === false ||
            project?.members.some(({ project }) => project.environmentId === entry.environmentId) ||
            (selectedIds !== null &&
              selectedProjectKey === null &&
              projectGroups.some((group) =>
                group.members.some(({ project }) => project.environmentId === entry.environmentId),
              ))),
      )
    : [];
  const selectedCount =
    selectedTargets.length +
    offline.filter((entry) => selectedIds?.has(entry.environmentId)).length;
  return {
    title: gt`Filter settings environments and projects`,
    icon:
      selectedIds === null && selectedProjectKey === null
        ? "line.3.horizontal.decrease"
        : "line.3.horizontal.decrease.circle.fill",
    items: [
      {
        id: "environments",
        title:
          selectedIds === null
            ? gt`All environments`
            : gt`${plural(
                { count: selectedCount },
                {
                  one: part`${{ count: selectedCount }} environment`,
                  other: part`${{ count: selectedCount }} environments`,
                },
              )}`,
        items: [
          {
            id: "all",
            title: offline.length ? gt`All environments` : gt`All connected environments`,
            selected: selectedIds === null,
            onPress: selectAll,
          },
          ...availableTargets.map((entry) => ({
            id: `environment:${entry.environmentId}`,
            title: entry.label,
            icon: ENVIRONMENT_MACHINE_SYMBOLS[resolveEnvironmentMachineKind(entry.serverConfig)],
            subtitle: entry.displayUrl ?? undefined,
            selected: selectedIds === null || selectedIds.has(entry.environmentId),
            onPress: () => toggleEnvironment(entry.environmentId),
          })),
          ...offline.map((entry) => ({
            id: `environment:${entry.environmentId}`,
            title: entry.label,
            subtitle: gt`Offline`,
            selected: selectedIds === null || selectedIds.has(entry.environmentId),
            onPress: () => toggleEnvironment(entry.environmentId, true),
          })),
        ],
      },
      {
        id: "projects",
        title:
          selectableProjectGroups.find((group) => group.key === selectedProjectKey)?.label ??
          (selectedProjectKey === null ? gt`All projects` : gt`Unavailable project`),
        items: [
          {
            id: "project:all",
            title: gt`All projects`,
            selected: selectedProjectKey === null,
            onPress: () => selectProject(null),
          },
          ...selectableProjectGroups.map((group) => ({
            id: `project:${group.key}`,
            title: group.archived ? gt`${{ project: group.label }} · Archived` : group.label,
            selected: selectedProjectKey === group.key,
            onPress: () => selectProject(group.key),
          })),
        ],
      },
    ],
  };
}
