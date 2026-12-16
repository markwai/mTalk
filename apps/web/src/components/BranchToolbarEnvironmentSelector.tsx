import { type ComposerControlSize, ComposerSelectControl } from "./chat/ComposerControl";
import { useAtomValue } from "@effect/atom-react";
import { shortcutLabelForCommand } from "../keybindings";
import { primaryServerKeybindingsAtom } from "../state/server";
import type { EnvironmentId } from "@t3tools/contracts";
import { PlusIcon, ScaleIcon } from "lucide-react";
import { Fragment, memo, type ReactNode, useRef, useState } from "react";
import { T, useGT } from "gt-react";

import {
  handleHighlightedPinKeyDown,
  isPinnedSectionBoundary,
  useSetEnvironmentPinned,
} from "../hooks/useEnvironmentPin";
import { useOrderWhileOpen } from "../hooks/useOrderWhileOpen";
import { cn } from "~/lib/utils";
import { ADD_TO_MACHINE_LABEL_CLASS, type EnvironmentOption } from "./BranchToolbar.logic";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import {
  EnvironmentHereBadge,
  EnvironmentName,
  useEnvironmentTooltipLabel,
} from "./EnvironmentName";
import {
  MachineLoadDot,
  MachineLoadPill,
  useMachineLoadSummary,
} from "../mtalk/machines/MachineLoadIndicator";
import { ProjectPinButton } from "./ProjectPinButton";
import { useComposerMenuProps } from "./chat/composerEventScope";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectSeparator,
  SelectValue,
} from "./ui/select";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import type { MachinePickControl } from "./chat/useComposerMachinePick";
import {
  machinePickCanRetry,
  MachinePickCurrentBody,
  MachinePickRowBody,
  MachinePickStatus,
} from "./chat/MachinePickRows";
import { textDirection } from "~/textDirection";

interface BranchToolbarEnvironmentSelectorProps {
  /** The model picker's size, so the two read as siblings in the composer footer. */
  size: ComposerControlSize;
  autoEnvironmentLabel?: string | undefined;
  onAutoEnvironment?: (() => void) | undefined;
  envLocked: boolean;
  environmentId: EnvironmentId;
  availableEnvironments: readonly EnvironmentOption[];
  onEnvironmentChange?: (environmentId: EnvironmentId) => void;
  onAddToMachine?: (() => void) | undefined;
  /** On a started thread: the machine its next message moves it to. */
  machinePick?: MachinePickControl | null | undefined;
}

// Action values cannot collide with server-minted environment IDs.
const AUTO_VALUE = "action:auto";
const ADD_MACHINE_VALUE = "action:add-machine";
const environmentValue = (id: EnvironmentId) => `env:${id}`;

/** The machine's name; a narrow composer keeps only the icon beside it. */
function MachineLabel({ children, text }: { children: ReactNode; text?: string | undefined }) {
  return (
    <span
      dir={text ? textDirection(text) : undefined}
      data-composer-control-label
      className="min-w-0 max-w-[160px] truncate @max-md/composer-surface:sr-only"
    >
      {children}
    </span>
  );
}

// Never narrower than its icon and padding, so a crowded footer cannot crush it under a neighbour.
const machineMinWidthClass = (size: ComposerControlSize) => (size === "xs" ? "min-w-7" : "min-w-8");

const machineIconClass = (size: ComposerControlSize) =>
  cn("shrink-0", size === "xs" ? "size-3" : "size-4 sm:size-3.5");

export const BranchToolbarEnvironmentSelector = memo(function BranchToolbarEnvironmentSelector({
  size,
  autoEnvironmentLabel,
  onAutoEnvironment,
  envLocked,
  environmentId,
  availableEnvironments,
  onEnvironmentChange,
  onAddToMachine,
  machinePick,
}: BranchToolbarEnvironmentSelectorProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const setEnvironmentPinned = useSetEnvironmentPinned();
  const composerFloatingLayerProps = useComposerMenuProps();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const shortcutLabel = shortcutLabelForCommand(keybindings, "composer.host");
  const pinShortcutLabel = shortcutLabelForCommand(keybindings, "thread.pin");
  const orderedEnvironments = useOrderWhileOpen(
    availableEnvironments,
    (env) => env.environmentId,
    open,
  );
  const activeEnvironment =
    availableEnvironments.find((env) => env.environmentId === environmentId) ?? null;
  const activeEnvironmentTooltip = useEnvironmentTooltipLabel(
    autoEnvironmentLabel ? null : activeEnvironment?.environmentId,
    autoEnvironmentLabel ?? activeEnvironment?.label ?? gt`Run on`,
  );
  const activeLoadSummary = useMachineLoadSummary(
    autoEnvironmentLabel ? null : activeEnvironment?.environmentId,
  );
  const lockedEnvironmentTooltip = useEnvironmentTooltipLabel(
    activeEnvironment?.environmentId,
    activeEnvironment?.label ?? gt`Run on`,
  );
  const lockedLoadSummary = useMachineLoadSummary(activeEnvironment?.environmentId);

  const environmentItems = [
    ...(onAutoEnvironment
      ? [{ value: AUTO_VALUE, label: autoEnvironmentLabel ?? gt`Auto balance` }]
      : []),
    ...orderedEnvironments.map((env) => ({
      value: environmentValue(env.environmentId),
      label: env.label,
    })),
    ...(onAddToMachine ? [{ value: ADD_MACHINE_VALUE, label: gt`Add to another machine` }] : []),
  ];

  if (envLocked && machinePick) {
    return (
      <MachinePickSelect
        size={size}
        control={machinePick}
        current={activeEnvironment}
        shortcutLabel={shortcutLabel}
      />
    );
  }

  // Nothing to choose: the machine's name alone, at the picker's height so the row stays level.
  if (envLocked || (onEnvironmentChange === undefined && onAddToMachine === undefined)) {
    const lockedRow = (
      <span
        className={cn(
          "inline-flex h-7 max-w-full shrink items-center border border-transparent text-muted-foreground",
          machineMinWidthClass(size),
          size === "xs" ? "gap-1.5 px-1.75 text-sm sm:h-6 sm:text-xs" : "gap-1.5 px-2 sm:text-sm",
        )}
        data-composer-machine-control
      >
        <span className="sr-only">{gt`Runs on ${{ machine: activeEnvironment?.label ?? "" }}`}</span>
        <span aria-hidden className="contents">
          <EnvironmentMachineIcon
            kind={activeEnvironment?.machine ?? "server"}
            className={machineIconClass(size)}
          />
          <MachineLabel text={activeEnvironment?.label}>
            {activeEnvironment?.label ?? gt`Run on`}
          </MachineLabel>
          <EnvironmentHereBadge
            environmentId={activeEnvironment?.environmentId}
            className="@max-md/composer-surface:hidden"
          />
          <MachineLoadDot
            environmentId={activeEnvironment?.environmentId}
            className="@max-md/composer-surface:hidden"
          />
        </span>
      </span>
    );
    return (
      <SharedTooltipTrigger
        render={lockedRow}
        label={
          lockedLoadSummary
            ? `${lockedEnvironmentTooltip} · ${lockedLoadSummary}`
            : lockedEnvironmentTooltip
        }
      />
    );
  }

  const triggerLabel = autoEnvironmentLabel ?? activeEnvironment?.label;
  return (
    <Select
      modal={false}
      open={open}
      onOpenChange={setOpen}
      value={autoEnvironmentLabel ? AUTO_VALUE : environmentValue(environmentId)}
      onValueChange={(value) => {
        if (value === ADD_MACHINE_VALUE) {
          onAddToMachine?.();
        } else if (value === AUTO_VALUE) {
          onAutoEnvironment?.();
        } else if (value?.startsWith("env:")) {
          onEnvironmentChange?.(value.slice(4) as EnvironmentId);
        }
      }}
      items={environmentItems}
    >
      <SharedTooltipTrigger
        render={
          <ComposerSelectControl
            size={size}
            className={cn("max-w-full shrink", machineMinWidthClass(size))}
            aria-label={gt`Run on: ${{ machine: autoEnvironmentLabel ?? activeEnvironment?.label ?? "" }}`}
            data-composer-shortcut="composer.host"
            data-composer-machine-control
          />
        }
        label={
          <>
            {activeEnvironmentTooltip}
            {activeLoadSummary ? ` · ${activeLoadSummary}` : null}
            {shortcutLabel ? ` · ${shortcutLabel}` : null}
          </>
        }
      >
        {autoEnvironmentLabel ? (
          <ScaleIcon className={machineIconClass(size)} aria-hidden="true" />
        ) : (
          <EnvironmentMachineIcon
            kind={activeEnvironment?.machine ?? "server"}
            className={machineIconClass(size)}
          />
        )}
        <MachineLabel text={triggerLabel}>{triggerLabel ?? <SelectValue />}</MachineLabel>
        {autoEnvironmentLabel ? null : (
          <>
            <EnvironmentHereBadge
              environmentId={activeEnvironment?.environmentId}
              className="@max-md/composer-surface:hidden"
            />
            <MachineLoadDot
              environmentId={activeEnvironment?.environmentId}
              className="@max-md/composer-surface:hidden"
            />
          </>
        )}
      </SharedTooltipTrigger>
      <SelectPopup
        alignItemWithTrigger={false}
        onKeyDown={(event) =>
          handleHighlightedPinKeyDown(
            event,
            keybindings,
            orderedEnvironments,
            (env) => env.environmentId,
            (env) => setEnvironmentPinned(env.environmentId, !env.pinned),
          )
        }
        {...composerFloatingLayerProps}
      >
        <SelectGroup>
          <SelectGroupLabel>
            <T>Run on</T>
          </SelectGroupLabel>
          {onAutoEnvironment && (
            <SelectItem
              value={AUTO_VALUE}
              onClick={() => {
                if (autoEnvironmentLabel) onAutoEnvironment?.();
              }}
            >
              <span className="inline-flex items-center gap-1.5">
                <ScaleIcon className="size-3" aria-hidden="true" />
                {autoEnvironmentLabel ?? gt`Auto balance`}
              </span>
            </SelectItem>
          )}
          {orderedEnvironments.map((env, index) => {
            const showPinnedBreak = isPinnedSectionBoundary(
              orderedEnvironments,
              index,
              (candidate) => candidate.pinned === true,
            );
            return (
              <Fragment key={env.environmentId}>
                {showPinnedBreak ? <SelectSeparator /> : null}
                <DraftEnvironmentSelectItem
                  env={env}
                  disabled={
                    onEnvironmentChange === undefined && env.environmentId !== environmentId
                  }
                  pinShortcutLabel={pinShortcutLabel}
                  onTogglePinned={() => setEnvironmentPinned(env.environmentId, !env.pinned)}
                />
              </Fragment>
            );
          })}
          {onAddToMachine ? (
            <SelectItem value={ADD_MACHINE_VALUE}>
              <span className={ADD_TO_MACHINE_LABEL_CLASS}>
                <PlusIcon aria-hidden="true" className="size-3" />
                <T>Add to another machine</T>
              </span>
            </SelectItem>
          ) : null}
        </SelectGroup>
      </SelectPopup>
    </Select>
  );
});

const CURRENT_VALUE = "machine:current";
const RETRY_VALUE = "machine:retry";

/** A started thread's machine: the pick moves it with the next message, as a model pick does. */
function MachinePickSelect(props: {
  readonly size: ComposerControlSize;
  readonly control: MachinePickControl;
  readonly current: EnvironmentOption | null;
  readonly shortcutLabel: string | null;
}) {
  const gt = useGT();
  const composerFloatingLayerProps = useComposerMenuProps();
  const { control, current } = props;
  const pickedRow = control.rows?.find((row) => row.environmentId === control.picked);
  const shownLabel = control.pickedLabel ?? current?.label ?? gt`Run on`;
  const shownEnvironmentId = control.picked ?? current?.environmentId;
  const shownTooltipLabel = useEnvironmentTooltipLabel(
    shownEnvironmentId,
    control.pickedLabel === null
      ? shownLabel
      : gt`Moves to ${{ machine: control.pickedLabel }} on next send`,
  );
  const shownLoadSummary = useMachineLoadSummary(shownEnvironmentId);
  const currentLoadSummary = useMachineLoadSummary(current?.environmentId);
  const items = [
    { value: CURRENT_VALUE, label: current?.label ?? gt`This machine` },
    ...(control.rows ?? [])
      .filter((row) => !row.current)
      .map((row) => ({ value: environmentValue(row.environmentId), label: row.label })),
  ];
  // Asking again keeps the list open: the machines answer into it.
  const [open, setOpen] = useState(false);
  const retried = useRef(false);
  return (
    <Select
      modal={false}
      open={open}
      value={control.picked === null ? CURRENT_VALUE : environmentValue(control.picked)}
      onOpenChange={(next) => {
        if (!next && retried.current) {
          retried.current = false;
          return;
        }
        setOpen(next);
        control.onOpenChange(next);
      }}
      onValueChange={(value) => {
        if (value === RETRY_VALUE) {
          retried.current = true;
          control.retry();
        } else if (value === CURRENT_VALUE) {
          control.onKeepHere();
        } else if (value?.startsWith("env:")) {
          control.onPick(value.slice(4) as EnvironmentId);
        }
      }}
      items={items}
    >
      <SharedTooltipTrigger
        render={
          <ComposerSelectControl
            size={props.size}
            className={cn("max-w-full shrink", machineMinWidthClass(props.size))}
            aria-label={
              control.pickedLabel === null
                ? gt`Run on: ${{ machine: current?.label ?? "" }}`
                : gt`Run on: ${{ current: current?.label ?? "" }}, moves to ${{ machine: control.pickedLabel }} on next send`
            }
            data-composer-shortcut="composer.host"
            data-composer-machine-control
          />
        }
        label={
          <>
            {shownTooltipLabel}
            {shownLoadSummary ? ` · ${shownLoadSummary}` : null}
            {props.shortcutLabel ? ` · ${props.shortcutLabel}` : null}
          </>
        }
      >
        <EnvironmentMachineIcon
          aria-hidden
          kind={pickedRow?.machine ?? current?.machine ?? "server"}
          className={machineIconClass(props.size)}
        />
        <MachineLabel>{shownLabel}</MachineLabel>
        <EnvironmentHereBadge
          environmentId={shownEnvironmentId}
          className="@max-md/composer-surface:hidden"
        />
        <MachineLoadDot
          environmentId={shownEnvironmentId}
          className="@max-md/composer-surface:hidden"
        />
      </SharedTooltipTrigger>
      <SelectPopup
        alignItemWithTrigger={false}
        className="max-w-80"
        {...composerFloatingLayerProps}
      >
        <SelectGroup>
          <SelectGroupLabel>
            <T>Run on</T>
          </SelectGroupLabel>
          <SelectItem value={CURRENT_VALUE} aria-description={currentLoadSummary ?? undefined}>
            <MachinePickCurrentBody control={control} current={current} />
          </SelectItem>
          <MachinePickStatus control={control} />
          {machinePickCanRetry(control) ? (
            <SelectItem value={RETRY_VALUE} hideIndicator>
              <T>Retry</T>
            </SelectItem>
          ) : null}
          {(control.rows ?? [])
            .filter((row) => !row.current)
            .map((row) => (
              <MachinePickSelectItem key={row.environmentId} row={row} />
            ))}
        </SelectGroup>
      </SelectPopup>
    </Select>
  );
}

function DraftEnvironmentSelectItem({
  env,
  disabled,
  pinShortcutLabel,
  onTogglePinned,
}: {
  readonly env: EnvironmentOption;
  readonly disabled: boolean;
  readonly pinShortcutLabel: string | null;
  readonly onTogglePinned: () => void;
}) {
  const loadSummary = useMachineLoadSummary(env.environmentId);
  return (
    <SelectItem
      value={environmentValue(env.environmentId)}
      data-pin-item-id={env.environmentId}
      disabled={disabled}
      aria-description={loadSummary ?? undefined}
    >
      <span className="flex w-full min-w-0 items-center gap-1.5">
        <EnvironmentMachineIcon kind={env.machine} className="size-3 shrink-0" />
        <EnvironmentName environmentId={env.environmentId} label={env.label} className="flex-1" />
        <MachineLoadPill environmentId={env.environmentId} srSummary={false} />
        <ProjectPinButton
          name={env.label}
          pinned={env.pinned === true}
          shortcutLabel={pinShortcutLabel}
          onToggle={onTogglePinned}
        />
      </span>
    </SelectItem>
  );
}

function MachinePickSelectItem({
  row,
}: {
  readonly row: NonNullable<MachinePickControl["rows"]>[number];
}) {
  const loadSummary = useMachineLoadSummary(row.environmentId);
  return (
    <SelectItem
      value={environmentValue(row.environmentId)}
      disabled={row.reason !== null}
      aria-description={loadSummary ?? undefined}
    >
      <MachinePickRowBody row={row} />
    </SelectItem>
  );
}
