import type { MachinePickRow } from "@t3tools/client-runtime/machine-pick";
import { T, useGT } from "gt-react";

import type { EnvironmentOption } from "../BranchToolbar.logic";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { EnvironmentName } from "../EnvironmentName";
import { MachineLoadPill } from "../../mtalk/machines/MachineLoadIndicator";
import type { MachinePickControl } from "./useComposerMachinePick";

/** A machine in the picker: its name, and why it cannot take the thread or that it links on send. */
export function MachinePickRowBody(props: { readonly row: MachinePickRow }) {
  const gt = useGT();
  const { row } = props;
  const autoCloneNote =
    row.autoClone === undefined
      ? null
      : row.autoClone.restoredArchived === true
        ? row.linksOnSend
          ? gt`Links & restores archived project on send`
          : gt`Restores archived project on send`
        : row.linksOnSend
          ? gt`Links & clones to ${{ path: row.autoClone.displayPath }} on send`
          : gt`Clones to ${{ path: row.autoClone.displayPath }} on send`;
  const subtitle =
    row.reason ??
    ([
      row.linksOnSend && autoCloneNote === null ? gt`Links on send` : null,
      autoCloneNote,
      row.conversationOnly === true ? gt`Conversation only` : null,
      row.scratchNotice ?? null,
    ]
      .filter(Boolean)
      .join(" · ") ||
      null);
  return (
    <span className="flex w-full min-w-0 flex-col gap-0.5">
      <span className="flex w-full min-w-0 items-center gap-1.5">
        <EnvironmentMachineIcon aria-hidden kind={row.machine} className="size-3 shrink-0" />
        <EnvironmentName environmentId={row.environmentId} label={row.label} className="flex-1" />
        <MachineLoadPill environmentId={row.environmentId} srSummary={false} />
      </span>
      {subtitle !== null ? (
        <span className="ps-4.5 text-muted-foreground text-xs">{subtitle}</span>
      ) : null}
    </span>
  );
}

/** The thread's own machine, marked as such when another machine shares its name. */
export function MachinePickCurrentBody(props: {
  readonly control: MachinePickControl;
  readonly current: EnvironmentOption | null;
}) {
  const gt = useGT();
  const label = props.current?.label ?? gt`This machine`;
  const ambiguous = (props.control.rows ?? []).some((row) => !row.current && row.label === label);
  return (
    <span className="flex w-full min-w-0 items-center gap-1.5">
      <EnvironmentMachineIcon
        aria-hidden
        kind={props.current?.machine ?? "server"}
        className="size-3 shrink-0"
      />
      <EnvironmentName
        environmentId={props.current?.environmentId}
        label={label}
        className="flex-1"
      />
      {ambiguous ? (
        <span className="shrink-0 text-muted-foreground text-xs">
          <T>Current</T>
        </span>
      ) : null}
      <MachineLoadPill environmentId={props.current?.environmentId} srSummary={false} />
    </span>
  );
}

/**
 * While the other machines are asked, or why asking failed. Each picker offers asking again as
 * an item of its own, so the keyboard reaches it.
 */
export function MachinePickStatus(props: { readonly control: MachinePickControl }) {
  const { control } = props;
  if (control.rows !== null) return null;
  if (control.error === null) {
    return (
      <p role="status" className="px-2 py-1.5 text-muted-foreground text-xs">
        <T>Asking linked machines…</T>
      </p>
    );
  }
  return (
    <p role="alert" className="px-2 py-1.5 text-destructive text-xs">
      {control.error}
    </p>
  );
}

/** Whether the picker offers asking the machines again. */
export const machinePickCanRetry = (control: MachinePickControl) =>
  control.rows === null && control.error !== null;
