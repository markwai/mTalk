import type { MachinePickRow } from "@t3tools/client-runtime/machine-pick";
import { T, useGT } from "gt-react";

import type { EnvironmentOption } from "../BranchToolbar.logic";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import type { MachinePickControl } from "./useComposerMachinePick";

/** A machine in the picker: its name, and why it cannot take the thread or that it links on send. */
export function MachinePickRowBody(props: { readonly row: MachinePickRow }) {
  const gt = useGT();
  const { row } = props;
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className="flex min-w-0 items-center gap-1.5">
        <EnvironmentMachineIcon aria-hidden kind={row.machine} className="size-3 shrink-0" />
        <span className="min-w-0 truncate">{row.label}</span>
      </span>
      {row.reason !== null || row.linksOnSend ? (
        <span className="ps-4.5 text-muted-foreground text-xs">
          {row.reason ?? gt`Links on send`}
        </span>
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
    <span className="flex min-w-0 items-center gap-1.5">
      <EnvironmentMachineIcon
        aria-hidden
        kind={props.current?.machine ?? "server"}
        className="size-3 shrink-0"
      />
      <span className="min-w-0 truncate">{label}</span>
      {ambiguous ? (
        <span className="shrink-0 text-muted-foreground text-xs">
          <T>Current</T>
        </span>
      ) : null}
    </span>
  );
}

/** While the other machines are asked, or when asking failed, with a way to ask again. */
export function MachinePickStatus(props: { readonly control: MachinePickControl }) {
  const gt = useGT();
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
    <div role="alert" className="flex items-start gap-2 px-2 py-1.5 text-xs">
      <span className="min-w-0 flex-1 text-destructive">{control.error}</span>
      <button
        type="button"
        className="shrink-0 underline underline-offset-2"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          control.retry();
        }}
      >
        {gt`Retry`}
      </button>
    </div>
  );
}
