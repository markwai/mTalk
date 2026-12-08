import { useAtomValue } from "@effect/atom-react";
import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  collectUsageAccountRows,
  usageRowLimits,
  usageRowMessage,
  usageRowStatus,
  type UsageAccountRow,
} from "@t3tools/client-runtime/mtalk/usage/rows";
import { selectUsageHost } from "@t3tools/shared/mtalk/usage/host";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import * as Schema from "effect/Schema";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../components/ui/collapsible";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { PROVIDER_NAMES } from "./AccountRows";
import { compactCountdown, isSpendWindow, labelWindows } from "./threadDetailsAccountUsage.logic";

const DRIVERS = ["claudeAgent", "codex", "antigravity"] as const;
const COLLAPSED_KEY = "mtalk:thread-details-usage-collapsed";
const Collapsed = Schema.Array(Schema.String);

interface Account {
  readonly row: UsageAccountRow;
  readonly email: string | undefined;
  readonly quotas: readonly ServerProviderUsageWindow[];
  readonly spend: readonly ServerProviderUsageWindow[];
  readonly problem: boolean;
}

/**
 * Every account's limits, in the compact layout of the macOS sidebar's quota section: a
 * collapsible section per provider whose title keeps each account's peak use in view, then one
 * dense row per account with a line per limit (label, bar, % used, time to reset).
 */
export function ThreadDetailsAccountUsage() {
  const [collapsed, setCollapsed] = useLocalStorage<readonly string[], readonly string[]>(
    COLLAPSED_KEY,
    [],
    Collapsed,
  );
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const rows = collectUsageAccountRows(selectUsageHost(presentations).presentations).filter(
    (row) => usageRowStatus(row) !== "off",
  );
  const sections = DRIVERS.flatMap((driver) => {
    const accounts = rows
      .filter((row) => row.driver === driver)
      .map((row): Account => {
        const windows = usageRowLimits(row, now).windows;
        const quotas = windows.filter((window) => !isSpendWindow(window));
        return {
          row,
          email: driver === "antigravity" ? undefined : (row.state?.email ?? row.account?.email),
          quotas,
          spend: windows.filter(isSpendWindow),
          problem:
            usageRowStatus(row) !== null ||
            quotas.length === 0 ||
            quotas.some((window) => window.usedPercent >= 100),
        };
      })
      // Like the sidebar: the soonest reset first, accounts that cannot serve last.
      .toSorted(
        (a, b) => Number(a.problem) - Number(b.problem) || nextReset(a, now) - nextReset(b, now),
      );
    return accounts.length > 0 ? [{ driver, accounts }] : [];
  });
  if (sections.length === 0) return null;

  return (
    <div
      className="dropdown-glass isolate overflow-hidden rounded-2xl px-3 pt-1 pb-2"
      data-thread-details-account-usage
    >
      {/* Capped so Thread details below keeps room however many accounts there are. */}
      <div className="@container max-h-[min(26rem,45dvh)] overflow-y-auto">
        {sections.map(({ driver, accounts }) => (
          <ProviderSection
            key={driver}
            name={PROVIDER_NAMES[driver]}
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
    </div>
  );
}

function nextReset(account: Account, now: number) {
  const resets = account.quotas.flatMap((window) => {
    const at = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
    return at > now ? [at] : [];
  });
  return resets.length > 0 ? Math.min(...resets) : Number.POSITIVE_INFINITY;
}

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
  // One figure per row, in row order, so each can be matched to its account (0 without a reading,
  // as in the sidebar).
  const peaks = accounts.map(({ quotas }) =>
    String(Math.floor(Math.max(0, ...quotas.map((w) => w.usedPercent)))),
  );
  const localParts = accounts.map(({ email, row }) => (email ? email.split("@")[0] : row.name));
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <h3 className="mt-2 mb-1">
        <CollapsibleTrigger
          render={
            <button
              type="button"
              className="flex w-full cursor-pointer items-baseline gap-1.5 rounded-sm text-2xs font-semibold tracking-wider text-muted-foreground uppercase outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
        >
          <Chevron className="size-3 shrink-0 self-center" aria-hidden />
          <span className="flex-1 text-start">{name}</span>
          <span className="font-normal tracking-normal normal-case tabular-nums">
            {gt`${{ peaks: peaks.join(" · ") }}% used`}
          </span>
        </CollapsibleTrigger>
      </h3>
      <CollapsiblePanel animate={false}>
        {accounts.map((account, index) => (
          <AccountRow
            key={account.row.key}
            account={account}
            now={now}
            // Two accounts with the same local part (mark@a, mark@b) show their whole address.
            fullEmail={localParts.filter((part) => part === localParts[index]).length > 1}
          />
        ))}
      </CollapsiblePanel>
    </Collapsible>
  );
}

function AccountRow({
  account,
  now,
  fullEmail,
}: {
  readonly account: Account;
  readonly now: number;
  readonly fullEmail: boolean;
}) {
  const gt = useGT();
  const { row, email, quotas, spend } = account;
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
  const plan = row.account?.plan ?? row.state?.plan;
  const details = [
    plan,
    ...spend.map(
      (window) => gt`${{ label: window.label }}: ${{ used: Math.round(window.usedPercent) }}% used`,
    ),
    row.sourceLabel,
  ].filter((detail): detail is string => Boolean(detail));
  return (
    <div className="border-t border-border/65 py-0.75 text-2xs">
      <div className="@min-[240px]:grid @min-[240px]:grid-cols-[6.9em_minmax(0,1fr)] @min-[240px]:items-start @min-[240px]:gap-x-1.5">
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                tabIndex={0}
                aria-label={[fullName, ...details].join(", ")}
                className={cn(
                  "block truncate text-xs leading-5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  status !== null ? "text-destructive" : "text-foreground",
                )}
              />
            }
          >
            {shown}
          </TooltipTrigger>
          <TooltipPopup side="left" sideOffset={16}>
            <div className="flex flex-col gap-0.5">
              <span className="text-foreground">{fullName}</span>
              {details.map((detail) => (
                <span key={detail} className="text-muted-foreground">
                  {detail}
                </span>
              ))}
            </div>
          </TooltipPopup>
        </Tooltip>
        <div>
          {labelWindows(quotas).map(({ heading, windows }) => (
            <div key={heading ?? ""}>
              {heading ? (
                <div className="truncate text-3xs text-muted-foreground">{heading}</div>
              ) : null}
              {windows.map(({ window, label }) => (
                <LimitBar key={window.id} window={window} label={label} now={now} />
              ))}
            </div>
          ))}
        </div>
      </div>
      {message ? (
        <span
          className={cn(
            "line-clamp-2 text-3xs break-words",
            status !== null ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {message}
        </span>
      ) : null}
    </div>
  );
}

function LimitBar({
  window,
  label,
  now,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly label: string;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const used = Math.round(window.usedPercent);
  const fill = Math.max(0, Math.min(100, window.usedPercent));
  const resets = formatResetsIn(window, now, m);
  const summary = gt`${{ label: window.label }}: ${{ used }}% used, ${{ left: 100 - used }}% left`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            to="/usage"
            aria-label={[summary, resets].filter(Boolean).join(", ")}
            className="grid min-h-[1.4em] grid-cols-[3.2em_minmax(2em,1fr)_2.7em_3.3em] items-center gap-x-1.25 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        <span className="truncate text-muted-foreground">{label}</span>
        <span className="h-[5px] overflow-hidden rounded-xs bg-muted-foreground/30 dark:bg-muted-foreground/20">
          <span
            className={cn(
              "block h-full rounded-xs",
              fill < 60 ? "bg-success" : fill < 85 ? "bg-warning" : "bg-error",
            )}
            style={{ width: `${fill}%` }}
          />
        </span>
        <span className="text-end text-foreground tabular-nums">{used}%</span>
        <span className="text-end text-3xs whitespace-nowrap text-muted-foreground tabular-nums">
          {compactCountdown(window, now) ?? ""}
        </span>
      </TooltipTrigger>
      <TooltipPopup side="left" sideOffset={16}>
        <div className="flex flex-col gap-0.5">
          <span className="text-foreground">{summary}</span>
          {resets ? <span className="text-muted-foreground">{resets}</span> : null}
          <span className="text-muted-foreground">{gt`Open usage`}</span>
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}
