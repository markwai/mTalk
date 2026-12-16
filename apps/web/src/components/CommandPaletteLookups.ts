import { useAtomValue } from "@effect/atom-react";
import {
  type ClientSettings,
  type EnvironmentId,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";

import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { useClientSettings } from "../hooks/useSettings";
import { getProjectOrderKey } from "@t3tools/client-runtime/state/project-grouping";
import { withoutIdleMtalkAppProjects } from "@t3tools/client-runtime/mtalk/app";
import {
  hasMultipleEnvironmentsAtom,
  isClientHostEnvironment,
} from "../state/clientHostEnvironment";
import { useProjects, useQuietThreadShells } from "../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { hostEnvironmentIdAtom } from "../state/primaryEnvironment";
import { sortLogicalProjectsByRanks, useProjectSortRanks } from "../hooks/useSidebarProjectGroups";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import { legacyProjectCwdPreferenceKey, useUiStateStore } from "../uiStateStore";
import { orderItemsByPreferredIds } from "./Sidebar.logic";

export function resolveProjectEnvironmentLocation(input: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isClientHost: boolean;
  readonly isDesktopLocal: boolean;
  readonly hasMultipleEnvironments: boolean;
  readonly machine: ReturnType<typeof resolveEnvironmentMachineKind>;
  readonly localLabel: string;
  readonly localTaggedLabel: string;
}) {
  const isLocal = input.isClientHost || input.isDesktopLocal;
  return {
    environmentId: input.environmentId,
    isClientHost: input.isClientHost,
    kind: (isLocal ? "local" : "remote") as "local" | "remote",
    label:
      input.isClientHost && !input.hasMultipleEnvironments
        ? input.localLabel
        : isLocal && !input.isClientHost
          ? input.localTaggedLabel
          : input.label,
    machine: input.machine,
  };
}

// Each helper reads its own source hook so the compiler caches the derived value on that
// source. Taking the source as an argument instead leaves the helper hook-free, and the
// compiler then treats it as a plain function and caches nothing.
export function useEnvironmentLookups() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const hasMultipleEnvironments = useAtomValue(hasMultipleEnvironmentsAtom);
  const hostEnvironmentId = useAtomValue(hostEnvironmentIdAtom);
  const isDesktopRenderer = window.desktopBridge !== undefined;
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const projectEnvironmentLocationById = new Map(
    environments.map((environment) => {
      const isClientHost = isClientHostEnvironment(
        environment.environmentId,
        hostEnvironmentId,
        environment.entry.target,
        isDesktopRenderer,
      );
      return [
        environment.environmentId,
        resolveProjectEnvironmentLocation({
          environmentId: environment.environmentId,
          label: environment.label,
          isClientHost,
          isDesktopLocal: isDesktopLocalConnectionTarget(environment.entry.target),
          hasMultipleEnvironments,
          machine: resolveEnvironmentMachineKind(environment.serverConfig),
          localLabel: gt({ context: "machine location" })`Local`,
          localTaggedLabel: gt`${{ label: environment.label }} (Local)`,
        }),
      ] as const;
    }),
  );
  return { environmentLabelById, projectEnvironmentLocationById };
}

export function useProjectLookups() {
  const projects = useProjects();
  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project]),
  );
  return { projectByKey };
}

export const selectCommandPaletteClientSettings = (settings: ClientSettings) => ({
  sidebarProjectGroupingMode: settings.sidebarProjectGroupingMode,
  sidebarProjectGroupingOverrides: settings.sidebarProjectGroupingOverrides,
  sidebarProjectSortOrder: settings.sidebarProjectSortOrder,
  sidebarThreadSortOrder: settings.sidebarThreadSortOrder,
});

export function useSortedProjectGroups(environmentLabelById: ReadonlyMap<EnvironmentId, string>) {
  const resolve = useMessages();
  const threads = useQuietThreadShells();
  // Your mTalk App has its own palette group; list it here only while it has an open thread.
  const projects = withoutIdleMtalkAppProjects(useProjects(), threads);
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const clientSettings = useClientSettings(selectCommandPaletteClientSettings);
  const ranks = useProjectSortRanks(clientSettings.sidebarProjectSortOrder, "all");
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projectGroupingSettings = {
    sidebarProjectGroupingMode: clientSettings.sidebarProjectGroupingMode,
    sidebarProjectGroupingOverrides: clientSettings.sidebarProjectGroupingOverrides,
  };
  const orderedProjects = orderItemsByPreferredIds({
    items: projects,
    preferredIds: projectOrder,
    getId: getProjectOrderKey,
    getPreferenceIds: (project) => [
      getProjectOrderKey(project),
      legacyProjectCwdPreferenceKey(project.workspaceRoot),
    ],
  });
  const unsortedProjectGroups = buildSidebarProjectSnapshots(
    {
      projects: clientSettings.sidebarProjectSortOrder === "manual" ? orderedProjects : projects,
      settings: projectGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: (environmentId) => environmentLabelById.get(environmentId) ?? null,
    },
    resolve,
  );
  return sortLogicalProjectsByRanks(unsortedProjectGroups, ranks);
}
