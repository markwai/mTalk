import { parityStateIsMissing } from "@t3tools/client-runtime/mtalk/projectParity";
import type { EnvironmentId } from "@t3tools/contracts";
import { Link, useLocation } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";
import { observeResize } from "../../lib/observeResize";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { EnvironmentName, useEnvironmentTooltipLabel } from "../../components/EnvironmentName";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Button } from "../../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../components/ui/menu";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { SettingsGroup } from "../../components/settings/SettingsGroup";
import { useSettingsScope } from "../../components/settings/SettingsScopeContext";
import { selectProjectAxis } from "../../components/settings/settingsScopeAxis";
import { ProjectParityCell } from "./ProjectParityCell";
import { useProjectParity } from "./useProjectParity";

const columnsSchema = Schema.Array(Schema.String);
const defaultColumns: readonly string[] = [];
const PROJECT_PARITY_MISSING_HASH = "projects-missing";

function ProjectParityMachineHeader({
  environmentId,
  label,
  offline,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly offline: boolean;
}) {
  const tooltipLabel = useEnvironmentTooltipLabel(environmentId, label);
  return (
    <div className="min-w-0">
      <SharedTooltipTrigger
        render={<span className="flex min-h-5 min-w-0 items-center sm:min-h-4" />}
        label={tooltipLabel}
      >
        <EnvironmentName environmentId={environmentId} label={label} />
      </SharedTooltipTrigger>
      {offline ? (
        <span className="block">
          <T>offline</T>
        </span>
      ) : null}
    </div>
  );
}

export function ProjectParityList({ description }: { description: string }) {
  const gt = useGT();
  const { rows, machines, unpairedMachines } = useProjectParity(true);
  const { search, selectScope } = useSettingsScope();
  const hash = useLocation({ select: (location) => location.hash });
  const [filter, setFilter] = useState(hash === PROJECT_PARITY_MISSING_HASH ? "missing" : "all");
  const [previousHash, setPreviousHash] = useState(hash);
  if (hash !== previousHash) {
    setPreviousHash(hash);
    if (hash === PROJECT_PARITY_MISSING_HASH) setFilter("missing");
  }
  const missingOnly = filter === "missing";
  const [columnLimit, setColumnLimit] = useState(3);
  const observeTable = (element: HTMLDivElement) => {
    const measure = () =>
      setColumnLimit(element.clientWidth >= 640 ? 3 : element.clientWidth >= 480 ? 2 : 1);
    measure();
    return observeResize(element, measure);
  };
  const [saved, setSaved] = useLocalStorage(
    "mtalk:project-parity:machines",
    defaultColumns,
    columnsSchema,
  );
  const ordered = [
    ...new Set([
      ...saved.filter((id) => machines.some((machine) => machine.environmentId === id)),
      ...machines.map((machine) => machine.environmentId).filter((id) => !saved.includes(id)),
    ]),
  ];
  const selected = ordered
    .slice(0, columnLimit)
    .flatMap((id) => machines.filter((machine) => machine.environmentId === id));
  const scopeMachine = machines.find((machine) => machine.environmentId === search.machine);
  const shown =
    scopeMachine && !selected.includes(scopeMachine)
      ? [...selected.slice(0, -1), scopeMachine]
      : selected;
  const missing = (row: (typeof rows)[number]) =>
    shown.some((machine) => parityStateIsMissing(row.states.get(machine.environmentId)!));
  const projectRows = rows.filter((row) => !row.group.isScratch);
  const missingCount = projectRows.filter(missing).length;
  const visibleRows = rows.filter((row) => !missingOnly || (!row.group.isScratch && missing(row)));
  const onMachine = search.machine
    ? visibleRows.filter(
        (row) =>
          row.group.memberProjects.some((member) => member.environmentId === search.machine) ||
          (() => {
            const state = row.states.get(
              search.machine as (typeof machines)[number]["environmentId"],
            );
            return (
              state?.kind === "present" || (state?.kind === "offline" && state.projects.length > 0)
            );
          })(),
      )
    : visibleRows;
  const notOnMachine = search.machine
    ? visibleRows.filter((row) => !row.group.isScratch && !onMachine.includes(row))
    : [];
  const columns =
    shown.length === 3
      ? "grid-cols-[minmax(0,1fr)_repeat(3,9rem)]"
      : shown.length === 2
        ? "grid-cols-[minmax(0,1fr)_repeat(2,9rem)]"
        : shown.length === 1
          ? "grid-cols-[minmax(0,1fr)_9rem]"
          : "grid-cols-1";
  const renderRows = (entries: typeof rows) =>
    entries.map(({ group, states }) => (
      <div
        key={group.projectKey}
        onClick={() =>
          selectScope(
            selectProjectAxis(
              group.memberProjects.some((member) => member.environmentId === search.machine)
                ? search
                : {},
              group.projectKey,
            ),
          )
        }
        className={`grid min-w-0 cursor-pointer items-center gap-2 px-3 py-2.5 hover:bg-accent/50 sm:px-4 ${columns}`}
      >
        <button
          type="button"
          className="flex min-w-0 cursor-pointer items-center gap-2 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <ProjectFavicon project={group} className="size-4 shrink-0" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{group.displayName}</span>
            <SharedTooltipTrigger
              render={<span className="block truncate text-xs text-muted-foreground" />}
              label={group.workspaceRoot}
            >
              {group.isScratch ? `${group.memberProjects[0]?.environmentLabel ?? ""} · ` : ""}
              {group.workspaceRoot}
            </SharedTooltipTrigger>
          </span>
          <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        </button>
        {shown.map((machine) => (
          <div
            key={machine.environmentId}
            className="min-w-0"
            onClick={(event) => {
              if (event.target instanceof Element && event.target.closest("button"))
                event.stopPropagation();
            }}
          >
            <ProjectParityCell
              state={states.get(machine.environmentId)!}
              group={group}
              machine={machine}
              machines={machines}
            />
          </div>
        ))}
      </div>
    ));
  return (
    <div ref={observeTable} id={PROJECT_PARITY_MISSING_HASH} className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3 px-3 sm:px-4">
        <p className="text-sm text-muted-foreground">{description}</p>
        <ToggleGroup
          aria-label={gt`Filter projects by machine presence`}
          value={[missingOnly ? "missing" : "all"]}
          onValueChange={(values) => {
            if (values[0] === "all" || values[0] === "missing") setFilter(values[0]);
          }}
        >
          <Toggle value="all">{gt`All ${{ count: projectRows.length }}`}</Toggle>
          <Toggle value="missing">{gt`Missing on a machine ${{ count: missingCount }}`}</Toggle>
        </ToggleGroup>
      </div>
      <SettingsGroup>
        <div
          className={`grid min-w-0 items-start gap-2 px-3 py-2 text-xs text-muted-foreground sm:px-4 ${columns}`}
        >
          <div className="flex flex-wrap items-center gap-1">
            <span>
              <T>Project</T>
            </span>
            {machines.length > shown.length ? (
              <Menu>
                <MenuTrigger render={<Button size="xs" variant="ghost" />}>
                  <T>Machines</T>
                </MenuTrigger>
                <MenuPopup>
                  {shown.map((slot, index) => (
                    <div key={slot.environmentId}>
                      <p className="px-2 py-1 text-xs text-muted-foreground">{gt`Replace ${{ machine: slot.label }}`}</p>
                      {machines
                        .filter((machine) => !shown.includes(machine))
                        .map((machine) => (
                          <MenuItem
                            key={machine.environmentId}
                            onClick={() => {
                              const next = ordered.slice(0, 3);
                              const replaced = next[index]!;
                              const otherIndex = next.indexOf(machine.environmentId);
                              next[index] = machine.environmentId;
                              if (otherIndex >= 0) next[otherIndex] = replaced;
                              setSaved(next);
                            }}
                          >
                            <EnvironmentName
                              environmentId={machine.environmentId}
                              label={machine.label}
                            />
                          </MenuItem>
                        ))}
                    </div>
                  ))}
                </MenuPopup>
              </Menu>
            ) : null}
          </div>
          {shown.map((machine) => (
            <ProjectParityMachineHeader
              key={machine.environmentId}
              environmentId={machine.environmentId}
              label={machine.label}
              offline={machine.connection.phase !== "connected"}
            />
          ))}
        </div>
        {renderRows(onMachine)}
        {notOnMachine.length > 0 ? (
          <>
            <p className="px-3 py-2 text-xs font-medium sm:px-4">{gt`Not on ${{ machine: machines.find((machine) => machine.environmentId === search.machine)?.label ?? search.machine }}`}</p>
            {renderRows(notOnMachine)}
          </>
        ) : null}
        {missingOnly && visibleRows.filter((row) => !row.group.isScratch).length === 0 ? (
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>No projects are missing on the shown machines.</T>
          </p>
        ) : null}
      </SettingsGroup>
      {unpairedMachines.length > 0 ? (
        <p className="px-3 text-sm text-muted-foreground sm:px-4">
          {gt`Not paired with this device: ${{ machines: unpairedMachines.map((machine) => machine.label).join(", ") }}. `}
          <Link
            to="/settings/connections"
            className="underline underline-offset-2 hover:text-foreground"
          >
            <T>Pair in Settings → Environments</T>
          </Link>
        </p>
      ) : null}
    </div>
  );
}
