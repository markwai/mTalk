import { usageAccountOrderAtom } from "./state";
import { useAtomValue } from "@effect/atom-react";
import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  collectUsageAccountRows,
  usageCardGroups,
  usageRowDisplayWindow,
  usageRowLimits,
  usageRowMessage,
  usageRowResetNote,
  usageRowStaleNote,
  usageRowStatus,
  type UsageAccountRow,
} from "@t3tools/client-runtime/mtalk/usage/rows";
import { selectUsageHost } from "@t3tools/shared/mtalk/usage/host";
import { isPastReset } from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { RefreshCwIcon, ChevronDownIcon, ChevronRightIcon, TimerResetIcon } from "lucide-react";
import * as Schema from "effect/Schema";
import type { CSSProperties, ReactNode } from "react";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../components/ui/collapsible";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { useState } from "react";
import { Button } from "../../components/ui/button";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { usageProviderName } from "./AccountRows";
import {
  compactCountdown,
  decidingWindow,
  isSpendWindow,
  labelWindows,
  sectionColumns,
  usageTone,
  type WindowGroup,
} from "@t3tools/client-runtime/mtalk/usage/compactWindows";

const COLLAPSED_KEY = "mtalk:thread-details-usage-collapsed";
const Collapsed = Schema.Array(Schema.String);
/** Name, one cell per column (`--cols`), then the reset; the section header shares it to align. */
const GRID = "grid grid-cols-[minmax(0,1fr)_repeat(var(--cols),2.75em)_3.3em] items-center gap-x-1";

interface Account {
  readonly row: UsageAccountRow;
  readonly email: string | undefined;
  readonly quotas: readonly ServerProviderUsageWindow[];
  readonly spend: readonly ServerProviderUsageWindow[];
  readonly groups: readonly WindowGroup[];
  /** Set when the reading is old enough to grey out, with why. */
  readonly staleNote: string | null;
  readonly resetNote: string | null;
}

export interface AccountUsageSectionData {
  readonly driver: string;
  readonly accounts: readonly Account[];
}

export function useThreadDetailsAccountUsage(): {
  readonly sections: readonly AccountUsageSectionData[];
  readonly now: number;
  readonly showMissing: boolean;
} {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const formatTime = (iso: string) =>
    formatDayAwareTimestamp(iso, timestampFormat, now, undefined, m);
  const { order, card } = useAtomValue(usageAccountOrderAtom);
  const rows = card.showAccounts
    ? collectUsageAccountRows(selectUsageHost(presentations).presentations, order, now, true)
    : [];
  const sections = usageCardGroups(rows, card).map(({ driver, accounts: items }) => {
    const accounts = items.map((row): Account => {
      const limits = usageRowLimits(row, now);
      const windows = limits.windows;
      const ordinary = windows.filter((window) => !isSpendWindow(window));
      const quotas = ordinary.length ? ordinary : windows;
      const groups = labelWindows(quotas);
      return {
        row,
        email: driver === "antigravity" ? undefined : (row.state?.email ?? row.account?.email),
        quotas,
        spend: ordinary.length ? windows.filter(isSpendWindow) : [],
        groups,
        staleNote: usageRowStaleNote(row, limits.checkedAt, presentations, now, formatTime, m),
        resetNote: usageRowResetNote(limits, now, formatTime, m),
      };
    });
    return { driver, accounts };
  });
  return { sections, now, showMissing: card.showAccounts && rows.length === 0 };
}

/**
 * Every account's limits as a table, one line per account (per model pool for Antigravity): a
 * cell per limit whose tint fills to its % used, then when the deciding limit resets. Each
 * provider section collapses to one dot per account.
 */
export function ThreadDetailsAccountUsageSections({
  sections,
  now,
  showMissing,
}: ReturnType<typeof useThreadDetailsAccountUsage>) {
  const gt = useGT();
  const [collapsed, setCollapsed] = useLocalStorage<readonly string[], readonly string[]>(
    COLLAPSED_KEY,
    [],
    Collapsed,
  );
  if (!showMissing && sections.length === 0) return null;

  return (
    <div data-thread-details-account-usage>
      <RefreshUsage />
      {showMissing ? <p className="px-1 text-2xs text-muted-foreground">{gt`No reading`}</p> : null}
      {sections.map(({ driver, accounts }) => (
        <ProviderSection
          key={driver}
          name={usageProviderName(driver)}
          accounts={accounts}
          now={now}
          open={!collapsed.includes(driver)}
          onOpenChange={(open) =>
            setCollapsed((current) =>
              open ? current.filter((id) => id !== driver) : [...current, driver],
            )
          }
        />
      ))}
    </div>
  );
}

function RefreshUsage() {
  const gt = useGT();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const refresh = useAtomCommand(serverEnvironment.refreshProviders, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const run = async () => {
    setFailed(false);
    setBusy(true);
    const results = await Promise.all(
      [...presentations].flatMap(([environmentId, p]) =>
        p.entry.enabled && p.connection.phase === "connected"
          ? [refresh({ environmentId, input: { limitsOnly: true, fresh: true } })]
          : [],
      ),
    );
    setBusy(false);
    setFailed(!results.length || results.some((result) => result._tag !== "Success"));
  };
  return (
    <div className="flex items-center justify-between px-1 text-2xs text-muted-foreground">
      <Link to="/usage">{gt`Usage limits`}</Link>
      {failed ? <span role="alert">{gt`Refresh failed`}</span> : null}
      <Button
        size="micro"
        variant="ghost"
        disabled={busy}
        aria-label={gt`Refresh limits`}
        onClick={() => void run()}
      >
        <RefreshCwIcon className="size-3" aria-hidden />
        {busy ? gt`Refreshing…` : null}
      </Button>
    </div>
  );
}
const TONE_FILL = { ok: "bg-success/30", warn: "bg-warning/45", out: "bg-error/55" } as const;
const TONE_DOT = { ok: "bg-success", warn: "bg-warning", out: "bg-error" } as const;

function ProviderSection({
  name,
  accounts,
  now,
  open,
  onOpenChange,
}: {
  readonly name: string;
  readonly accounts: readonly Account[];
  readonly now: number;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const columns = sectionColumns(
    accounts.flatMap(({ groups }) => groups.map((group) => group.windows)),
  );
  const peaks = accounts.map(({ quotas }) => Math.max(0, ...quotas.map((w) => w.usedPercent)));
  const localParts = accounts.map(({ email, row }) => (email ? email.split("@")[0] : row.name));
  // `repeat(0, …)` is invalid CSS, so a section without readings keeps one empty column.
  const cols = { "--cols": Math.max(1, columns.length) } as CSSProperties;
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <h3 className="mt-1">
        <CollapsibleTrigger
          render={
            <button
              type="button"
              style={cols}
              className={cn(
                GRID,
                "h-6 w-full cursor-pointer rounded-sm px-1 text-2xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              )}
            />
          }
        >
          <span className="flex min-w-0 items-center gap-1 font-semibold tracking-wider uppercase">
            <Chevron className="size-3 shrink-0" aria-hidden />
            <span className="truncate">{name}</span>
          </span>
          {open ? (
            <>
              {columns.map((column) => (
                <span key={column} aria-hidden className="truncate text-end text-3xs">
                  {column}
                </span>
              ))}
              <TimerResetIcon aria-hidden className="size-3 justify-self-end" />
            </>
          ) : (
            <span aria-hidden className="col-[2/-1] flex justify-end gap-0.5">
              {accounts.map((account, index) => (
                <span
                  key={account.row.key}
                  className={cn(
                    "size-1.5 rounded-full",
                    usageRowStatus(account.row) !== null || account.quotas.length === 0
                      ? "border border-destructive"
                      : account.staleNote
                        ? "bg-muted-foreground/50"
                        : TONE_DOT[usageTone(peaks[index]!)],
                  )}
                />
              ))}
            </span>
          )}
          <span className="sr-only">
            {gt`${{ peaks: peaks.map((peak) => Math.floor(peak)).join(" · ") }}% used`}
          </span>
        </CollapsibleTrigger>
      </h3>
      <CollapsiblePanel animate={false}>
        <div style={cols}>
          {accounts.map((account, index) => (
            <AccountLines
              key={account.row.key}
              account={account}
              columns={columns}
              now={now}
              // Two accounts with the same local part (mark@a, mark@b) show their whole address.
              fullEmail={localParts.filter((part) => part === localParts[index]).length > 1}
            />
          ))}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function AccountLines({
  account,
  columns,
  now,
  fullEmail,
}: {
  readonly account: Account;
  readonly columns: readonly string[];
  readonly now: number;
  readonly fullEmail: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { row, email, quotas, spend, groups, staleNote, resetNote } = account;
  const status = usageRowStatus(row);
  const shown = [email ? (fullEmail ? email : email.split("@")[0]) : row.name, row.secondaryLabel]
    .filter(Boolean)
    .join(" · ");
  const fullName = [email ?? row.name, row.secondaryLabel].filter(Boolean).join(" · ");
  const statusLabel =
    status === "unavailable"
      ? gt`Unavailable`
      : status === "attention"
        ? gt`Needs attention`
        : gt`Error`;
  // Hub messages are often JSON; show their human part, and only while something is wrong.
  const message =
    status !== null
      ? usageRowMessage(row.state, true).message || statusLabel
      : quotas.length === 0
        ? gt`No reading`
        : null;
  const summary = (window: ServerProviderUsageWindow) => {
    const used = Math.floor(window.usedPercent);
    return gt`${{ label: window.label }}: ${{ used }}% used, ${{ left: 100 - used }}% left`;
  };
  const withReset = (window: ServerProviderUsageWindow) =>
    [summary(window), formatResetsIn(usageRowDisplayWindow(window, now), now, m)]
      .filter(Boolean)
      .join(" · ");
  const plan = row.account?.plan ?? row.state?.plan;
  const details = [
    plan,
    ...spend.map(
      (window) => gt`${{ label: window.label }}: ${{ used: Math.round(window.usedPercent) }}% used`,
    ),
    row.sourceLabel,
    row.holders?.length
      ? gt`Account on ${{ macs: row.holders.map((holder) => holder.label).join(", ") }}`
      : undefined,
  ].filter((detail): detail is string => Boolean(detail));
  const tooltip = (
    <div className="flex flex-col gap-0.5">
      <span className="text-foreground">{fullName}</span>
      {message ? <span className="max-w-64 text-destructive">{message}</span> : null}
      {staleNote ? <span className="max-w-64 text-warning">{staleNote}</span> : null}
      {quotas.map((window) => (
        <span key={window.id} className="text-muted-foreground">
          {withReset(window)}
        </span>
      ))}
      {resetNote ? <span className="max-w-64 text-muted-foreground">{resetNote}</span> : null}
      {details.map((detail) => (
        <span key={detail} className="text-muted-foreground">
          {detail}
        </span>
      ))}
      <span className="text-muted-foreground">{gt`Open usage`}</span>
    </div>
  );

  // An account in error can still have readings; only one without any shows its message inline.
  if (quotas.length === 0) {
    return (
      <Line name={shown} label={[fullName, message].join(", ")} tooltip={tooltip} error>
        <span className="col-[2/-1] truncate text-3xs text-destructive">{message}</span>
      </Line>
    );
  }
  return groups.map(({ heading, windows }, index) => {
    const deciding = decidingWindow(windows.map(({ window }) => window));
    return (
      <Line
        key={heading ?? ""}
        name={index === 0 ? [shown, heading].filter(Boolean).join(" · ") : (heading ?? "")}
        sub={index > 0}
        error={status !== null}
        label={[
          [fullName, heading].filter(Boolean).join(" · "),
          message,
          staleNote,
          ...windows.map(({ window }) => withReset(window)),
        ]
          .filter(Boolean)
          .join(", ")}
        tooltip={tooltip}
      >
        {columns.map((column) => {
          const window = windows.find((labelled) => labelled.label === column)?.window;
          return window ? (
            <Cell
              key={column}
              window={window}
              lit={window === deciding?.window}
              muted={staleNote !== null || isPastReset(window, now)}
            />
          ) : (
            <span key={column} />
          );
        })}
        <span
          className={cn(
            "text-end text-3xs whitespace-nowrap tabular-nums",
            deciding?.blocked ? "font-medium text-destructive" : "text-muted-foreground",
          )}
        >
          {deciding
            ? (compactCountdown(deciding.window, now) ?? (deciding.blocked ? "?" : null))
            : null}
        </span>
      </Line>
    );
  });
}

function Line({
  name,
  label,
  tooltip,
  sub = false,
  error = false,
  children,
}: {
  readonly name: string;
  readonly label: string;
  readonly tooltip: ReactNode;
  readonly sub?: boolean;
  readonly error?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            to="/usage"
            aria-label={label}
            className={cn(
              GRID,
              "h-5 rounded-sm px-1 text-2xs outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            )}
          />
        }
      >
        <span
          className={cn(
            "truncate text-xs",
            sub && "ps-3",
            error ? "text-destructive" : sub ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {name}
        </span>
        {children}
      </TooltipTrigger>
      <TooltipPopup side="left" sideOffset={16}>
        {tooltip}
      </TooltipPopup>
    </Tooltip>
  );
}

/** `muted`: an old reading, or a limit estimated as refilled because its reset passed. */
function Cell({
  window,
  lit,
  muted,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly lit: boolean;
  readonly muted: boolean;
}) {
  const fill = Math.max(0, Math.min(100, window.usedPercent));
  return (
    <span className="relative h-3.5 overflow-hidden rounded-xs bg-muted-foreground/15 text-end leading-3.5 tabular-nums">
      <span
        aria-hidden
        className={cn(
          "absolute inset-y-0 start-0",
          muted ? "bg-muted-foreground/25" : TONE_FILL[usageTone(fill)],
        )}
        style={{ width: `${fill}%` }}
      />
      <span
        className={cn(
          "relative pe-0.5",
          muted ? "text-muted-foreground" : "text-foreground",
          lit && "font-semibold",
        )}
      >
        {Math.floor(window.usedPercent)}
      </span>
    </span>
  );
}
