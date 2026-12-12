import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { part, plural, useGT } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, View } from "react-native";

import { ProjectFavicon } from "../../components/ProjectFavicon";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { SegmentedControl } from "../../components/ui/SegmentedControl.shared";
import { SettingsSection } from "../../features/settings/components/SettingsSection";
import { useSettingsEnvironmentFilter } from "../../features/settings/settings-environment-filter";
import { projectIconScope } from "../../state/projectIconUpdates";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { parityRowSummary, shownParityMachines } from "./projectParity.logic";
import { ProjectParityActions, parityStateLabel } from "./ProjectParityStatus";
import type { MobileParityRow, MobileProjectParity } from "./useProjectParity";

export function ProjectParityList({ parity }: { readonly parity: MobileProjectParity }) {
  const gt = useGT();
  const { selectProject, selectedIds, selectedTargets, selectAll } = useSettingsEnvironmentFilter();
  const [filter, setFilter] = useState<"all" | "missing">("all");
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const saved = AsyncResult.isSuccess(preferences)
    ? (preferences.value.projectParityMachines ?? [])
    : [];
  const shown = shownParityMachines(parity.machines, saved, selectedIds);
  const projects = parity.rows.filter((row) => !row.group.isScratch);
  const missing = (row: MobileParityRow) => parityRowSummary(row.states, shown).missing.length > 0;
  const visible = projects.filter((row) => filter === "all" || missing(row));
  const onSelected = (row: MobileParityRow) =>
    selectedIds === null ||
    parity.machines.some((machine) => {
      const state = row.states.get(machine.environmentId);
      return (
        selectedIds.has(machine.environmentId) &&
        state &&
        "projects" in state &&
        state.projects.length > 0
      );
    });
  const rows = visible.filter(onSelected);
  const notOnSelected = visible.filter((row) => !onSelected(row));
  const scratch = parity.rows.filter(
    (row) =>
      row.group.isScratch &&
      (selectedIds === null ||
        row.group.memberProjects.some((project) => selectedIds.has(project.environmentId))),
  );
  const swapOptions = shown.flatMap((slot, index) =>
    parity.machines
      .filter((machine) => !shown.includes(machine))
      .map((machine) => ({ id: `${index}:${machine.environmentId}`, index, machine, slot })),
  );
  const connectedIds = new Set(selectedTargets.map((entry) => entry.environmentId));
  const renderRow = (row: MobileParityRow) => (
    <ProjectRow
      key={row.group.key}
      row={row}
      project={
        Platform.OS === "ios"
          ? (projectIconScope(row.group.memberProjects, selectedIds, connectedIds).representative ??
            row.group.representative)
          : row.group.representative
      }
      shown={shown}
      machines={parity.machines}
      onPress={() => {
        if (!onSelected(row)) selectAll();
        selectProject(row.group.key);
      }}
    />
  );
  return (
    <View className="gap-4">
      <Text className="px-2 text-base text-foreground-muted">
        {Platform.OS === "ios"
          ? gt`Choose a project to change its icon or name, manage checkouts, or remove it.`
          : gt`Choose a project to manage its name, checkouts and removal.`}
      </Text>
      <SegmentedControl
        selected={filter}
        onSelect={setFilter}
        options={[
          { value: "all", label: gt`All ${{ count: projects.length }}` },
          {
            value: "missing",
            label: gt`Missing on a machine ${{ count: projects.filter(missing).length }}`,
          },
        ]}
      />
      {parity.machines.length > 3 ? (
        <Menu
          title={gt`Machines`}
          actions={shown.map((slot, index) => ({
            id: `slot:${index}`,
            title: gt`Replace ${{ machine: slot.label }}`,
            subactions: swapOptions
              .filter((option) => option.index === index)
              .map((option) => ({ id: option.id, title: option.machine.label })),
          }))}
          onPressAction={({ nativeEvent }) => {
            const option = swapOptions.find((candidate) => candidate.id === nativeEvent.event);
            if (option)
              void savePreferences({
                projectParityMachines: shown.map((machine, index) =>
                  index === option.index ? option.machine.environmentId : machine.environmentId,
                ),
              });
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Choose machines`}
            className="min-h-11 flex-row items-center gap-2 px-2"
          >
            <Text className="font-t3-medium text-primary-text">{gt`Machines`}</Text>
            <Text className="min-w-0 flex-1 text-sm text-foreground-muted">
              {shown.map((machine) => machine.label).join(" · ")}
            </Text>
            <SymbolView name="chevron.down" size={12} tintColorClassName="accent-chevron" />
          </Pressable>
        </Menu>
      ) : null}
      {rows.length > 0 ? <SettingsSection>{rows.map(renderRow)}</SettingsSection> : null}
      {notOnSelected.length > 0 ? (
        <SettingsSection
          title={
            selectedIds?.size === 1
              ? gt`Not on ${{ machine: parity.machines.find((machine) => selectedIds.has(machine.environmentId))?.label ?? gt`this machine` }}`
              : gt`Not on selected machines`
          }
        >
          {notOnSelected.map(renderRow)}
        </SettingsSection>
      ) : null}
      {visible.length === 0 ? (
        <Text className="px-2 text-sm text-foreground-muted">
          {filter === "missing"
            ? gt`No projects missing on the shown machines.`
            : gt`No projects yet.`}
        </Text>
      ) : null}
      {scratch.length > 0 ? (
        <SettingsSection title={gt`No project`}>{scratch.map(renderRow)}</SettingsSection>
      ) : null}
    </View>
  );
}

function ProjectRow({
  row,
  project,
  shown,
  machines,
  onPress,
}: {
  readonly row: MobileParityRow;
  readonly project: MobileParityRow["group"]["representative"];
  readonly shown: MobileProjectParity["machines"];
  readonly machines: MobileProjectParity["machines"];
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const { group } = row;
  const summary = parityRowSummary(row.states, shown);
  const scratchMachine = machines.find(
    (machine) => machine.environmentId === project.environmentId,
  );
  const scratchLabel = scratchMachine?.label ?? group.label;
  const line = group.isScratch
    ? project.workspaceRoot
    : summary.attention?.state.kind === "offline" && summary.missing.length > 1
      ? gt`Not on ${{ count: summary.missing.length }} of ${{ total: shown.length }} machines · ${{ offline: summary.attention.machine.label }} offline, last known`
      : summary.attention?.state.kind === "offline" &&
          summary.missing.length === 1 &&
          summary.missing[0]!.machine !== summary.attention.machine
        ? gt`Not on ${{ machine: summary.missing[0]!.machine.label }} · ${{ offline: summary.attention.machine.label }} offline, last known`
        : summary.attention
          ? parityStateLabel(summary.attention.state, summary.attention.machine.label, gt)
          : summary.missing.length === 1
            ? gt`Not on ${{ machine: summary.missing[0]!.machine.label }}`
            : summary.missing.length > 1
              ? gt`Not on ${{ count: summary.missing.length }} of ${{ total: shown.length }} machines`
              : shown.length === 2
                ? gt`On both machines`
                : shown.length === 1
                  ? gt`On ${{ machine: shown[0]!.label }}`
                  : gt`${plural({ count: shown.length }, { other: part`On all ${{ count: shown.length }} machines` })}`;
  const actionMachine =
    summary.attention?.state.kind === "cloning" || summary.attention?.state.kind === "failed"
      ? summary.attention.machine
      : summary.add;
  const actionState = actionMachine ? row.states.get(actionMachine.environmentId) : undefined;
  return (
    <View className="flex-row items-center gap-2 border-b border-border-subtle px-3 py-2">
      <Pressable
        accessibilityRole="button"
        onPress={onPress}
        accessibilityLabel={group.isScratch ? scratchLabel : group.label}
        accessibilityValue={{ text: line }}
        className="min-h-12 min-w-0 flex-1 flex-row items-center gap-3 py-1 active:opacity-70"
      >
        <ProjectFavicon
          environmentId={project.environmentId}
          projectTitle={project.title}
          workspaceRoot={project.workspaceRoot}
          faviconPath={project.faviconPath}
          projectIcon={project.projectIcon}
          isScratch={project.isScratch}
          size={30}
        />
        <View className="min-w-0 flex-1 gap-1">
          <Text className="text-base font-t3-medium text-foreground" numberOfLines={1}>
            {group.isScratch ? scratchLabel : group.label}
          </Text>
          <Text
            className={
              summary.attention?.state.kind === "offline"
                ? "text-sm text-foreground-muted opacity-50"
                : "text-sm text-foreground-muted"
            }
            numberOfLines={2}
          >
            {line}
          </Text>
        </View>
        {!actionMachine || group.isScratch ? (
          <SymbolView name="chevron.right" size={12} tintColorClassName="accent-chevron" />
        ) : null}
      </Pressable>
      {!group.isScratch && actionMachine && actionState ? (
        <View className="max-w-[40%]">
          <ProjectParityActions state={actionState} machine={actionMachine} row={row} />
        </View>
      ) : null}
    </View>
  );
}
