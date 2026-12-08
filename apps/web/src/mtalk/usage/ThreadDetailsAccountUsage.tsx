import { useAtomValue } from "@effect/atom-react";
import {
  collectUsageAccountGroups,
  usageRowLimits,
  usageRowStatus,
  type UsageAccountRow,
} from "@t3tools/client-runtime/mtalk/usage/rows";
import { selectUsageHost } from "@t3tools/shared/mtalk/usage/host";
import { useGT } from "gt-react";
import { ChevronRightIcon, GaugeIcon } from "lucide-react";
import * as Schema from "effect/Schema";

import { LimitRow, UsageRow } from "../../components/chat/ThreadDetailsUsage";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_ROW_CLASS,
} from "../../components/chat/threadDetailsPanelStyles";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../components/ui/collapsible";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { PROVIDER_NAMES } from "./AccountRows";

/** Every account's limits from the Usage page, in a collapsible card above Thread details. */
export function ThreadDetailsAccountUsage() {
  const gt = useGT();
  const [open, setOpen] = useLocalStorage("mtalk:thread-details-usage-open", true, Schema.Boolean);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const groups = collectUsageAccountGroups(selectUsageHost(presentations).presentations, now)
    .map((group) => ({
      ...group,
      rows: group.rows.filter((row) => usageRowStatus(row) !== "off"),
    }))
    .filter((group) => group.rows.length > 0);
  if (groups.length === 0) return null;

  return (
    <div
      className="dropdown-glass isolate overflow-hidden rounded-2xl p-2"
      data-thread-details-account-usage
    >
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger
          render={
            <button
              type="button"
              className={cn("flex items-center", THREAD_DETAILS_PANEL_ROW_CLASS)}
            />
          }
        >
          <GaugeIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
          <span className={cn("flex-1", THREAD_DETAILS_PANEL_LABEL_CLASS)}>{gt`Usage`}</span>
          <ChevronRightIcon
            className={cn(
              THREAD_DETAILS_PANEL_CHEVRON_CLASS,
              "transition-transform",
              open && "rotate-90",
            )}
            aria-hidden
          />
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <div className="flex flex-col gap-2 pt-1">
            {groups.map(({ driver, rows }) => (
              <section key={driver} aria-label={PROVIDER_NAMES[driver]}>
                <h3 className="px-2.5 pb-0.5 text-2xs font-medium text-foreground/80">
                  {PROVIDER_NAMES[driver]}
                </h3>
                {rows.map((row) => (
                  <AccountLimits key={row.key} row={row} now={now} showName={rows.length > 1} />
                ))}
              </section>
            ))}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}

function AccountLimits({
  row,
  now,
  showName,
}: {
  readonly row: UsageAccountRow;
  readonly now: number;
  readonly showName: boolean;
}) {
  const gt = useGT();
  const limits = usageRowLimits(row, now);
  const status = usageRowStatus(row);
  const email = row.driver === "antigravity" ? undefined : (row.state?.email ?? row.account?.email);
  const name = [email ?? row.name, row.secondaryLabel].filter(Boolean).join(" · ");
  const statusLabel =
    status === "error"
      ? gt`Error`
      : status === "unavailable"
        ? gt`Unavailable`
        : status === "attention"
          ? gt`Needs attention`
          : gt`No reading`;
  return (
    <div className="pt-0.5">
      {showName ? (
        <div className="truncate px-2.5 text-2xs text-muted-foreground">{name}</div>
      ) : null}
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        {limits.windows.length === 0 ? (
          <UsageRow
            label={gt({ context: "usage limits row label" })`Limits`}
            fill={null}
            tone={status === null ? null : "warning"}
            value={statusLabel}
            tooltip={<span className="text-foreground">{`${name}: ${statusLabel}`}</span>}
            opensUsage
          />
        ) : (
          limits.windows.map((window) => (
            <LimitRow key={window.id} window={window} now={now} accountLabel={name} />
          ))
        )}
      </div>
    </div>
  );
}
