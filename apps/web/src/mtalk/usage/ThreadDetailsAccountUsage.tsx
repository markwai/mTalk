import { useAtomValue } from "@effect/atom-react";
import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  collectUsageAccountRows,
  usageRowLimits,
  usageRowStatus,
  type UsageAccountRow,
} from "@t3tools/client-runtime/mtalk/usage/rows";
import { selectUsageHost } from "@t3tools/shared/mtalk/usage/host";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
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

const DRIVERS = ["claudeAgent", "codex", "antigravity"] as const;
const COLLAPSED_KEY = "mtalk:thread-details-usage-collapsed";
const Collapsed = Schema.Array(Schema.String);

interface Account {
  readonly row: UsageAccountRow;
  readonly windows: readonly ServerProviderUsageWindow[];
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
        return { row, windows, problem: usageRowStatus(row) !== null || windows.length === 0 };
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
  const resets = account.windows.flatMap((window) => {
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
  const peaks = accounts.flatMap(({ windows }) =>
    windows.length > 0
      ? [Math.round(Math.max(...windows.map((window) => window.usedPercent)))]
      : [],
  );
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <CollapsibleTrigger
        render={
          <button
            type="button"
            className="mt-2 mb-1 flex w-full cursor-pointer items-baseline gap-1.5 rounded-sm text-2xs font-semibold tracking-wider text-muted-foreground uppercase outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        <Chevron className="size-3 shrink-0 self-center" aria-hidden />
        <span className="flex-1 text-start">{name}</span>
        {peaks.length > 0 ? (
          <span className="font-normal tracking-normal normal-case tabular-nums">
            {gt`${{ peaks: peaks.join(" · ") }}% used`}
          </span>
        ) : null}
      </CollapsibleTrigger>
      <CollapsiblePanel animate={false}>
        {accounts.map((account) => (
          <AccountRow key={account.row.key} account={account} now={now} />
        ))}
      </CollapsiblePanel>
    </Collapsible>
  );
}

function AccountRow({ account, now }: { readonly account: Account; readonly now: number }) {
  const gt = useGT();
  const { row, windows, problem } = account;
  const email = row.driver === "antigravity" ? undefined : (row.state?.email ?? row.account?.email);
  const shortName = email ? email.split("@")[0] : row.name;
  const status = usageRowStatus(row);
  const message =
    row.state?.statusMessage ||
    row.state?.errorText ||
    (status === "unavailable"
      ? gt`Unavailable`
      : status === "attention"
        ? gt`Needs attention`
        : status === "error"
          ? gt`Error`
          : windows.length === 0
            ? gt`No reading`
            : null);
  const plan = row.account?.plan ?? row.state?.plan;
  const labels = shortLabels(windows);
  return (
    <div className="border-t border-border/65 py-0.75 text-2xs">
      <div className="@min-[240px]:grid @min-[240px]:grid-cols-[6.9em_minmax(0,1fr)] @min-[240px]:items-start @min-[240px]:gap-x-1.5">
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                tabIndex={0}
                className={cn(
                  "block truncate text-xs leading-5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  problem && status !== null ? "text-destructive" : "text-foreground",
                )}
              />
            }
          >
            {shortName}
          </TooltipTrigger>
          <TooltipPopup side="left" sideOffset={16}>
            <div className="flex flex-col gap-0.5">
              <span className="text-foreground">
                {[email ?? row.name, row.secondaryLabel].filter(Boolean).join(" · ")}
              </span>
              {plan ? <span className="text-muted-foreground">{plan}</span> : null}
              <span className="text-muted-foreground">{row.sourceLabel}</span>
            </div>
          </TooltipPopup>
        </Tooltip>
        <div>
          {windows.map((window, index) => (
            <LimitBar key={window.id} window={window} label={labels[index]!} now={now} />
          ))}
        </div>
      </div>
      {message ? (
        <span
          className={cn("block text-3xs", status ? "text-destructive" : "text-muted-foreground")}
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
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  const resetsIn = Number.isNaN(resetsAt)
    ? null
    : resetsAt > now
      ? formatDuration(resetsAt - now, m)
      : gt({ context: "a usage limit resets now" })`now`;
  const summary = gt`${{ label: window.label }}: ${{ used }}% used, ${{ left: 100 - used }}% left`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            tabIndex={0}
            aria-label={resetsIn ? gt`${{ summary }}, resets in ${{ resetsIn }}` : summary}
            className="grid min-h-[1.4em] grid-cols-[3.2em_minmax(2em,1fr)_2.7em_3.6em] items-center gap-x-1.25 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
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
        <span className="text-end tabular-nums">{used}%</span>
        <span className="truncate text-end text-3xs whitespace-nowrap text-muted-foreground tabular-nums">
          {resetsIn ?? ""}
        </span>
      </TooltipTrigger>
      <TooltipPopup side="left" sideOffset={16}>
        <div className="flex flex-col gap-0.5">
          <span className="text-foreground">{summary}</span>
          {resetsIn ? (
            <span className="text-muted-foreground">{gt`Resets in ${{ resetsIn }}`}</span>
          ) : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

const WINDOW_WORD = /^(session|weekly|monthly|daily|\d+-hour)$/i;

/**
 * The sidebar's short labels: 5h, wk, or mo by window length. A window that would share its
 * label with another on the same account is named by its qualifier instead ("Weekly · Fable"
 * becomes "Fable").
 */
function shortLabels(windows: readonly ServerProviderUsageWindow[]) {
  const base = windows.map(baseLabel);
  return windows.map((window, index) => {
    if (base.filter((label) => label === base[index]).length < 2) return base[index]!;
    const qualifier = window.label
      .split(" · ")
      .find((part) => !WINDOW_WORD.test(part.trim()))
      ?.trim()
      .split(/\s+/)[0];
    return qualifier ?? base[index]!;
  });
}

function baseLabel(window: ServerProviderUsageWindow) {
  const minutes = window.windowDurationMins;
  if (minutes !== undefined && minutes > 0) {
    const hours = Math.round(minutes / 60);
    return hours === 168 ? "wk" : hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
  }
  if (window.kind === "session") return "5h";
  if (window.kind === "weekly") return "wk";
  if (window.kind === "monthly") return "mo";
  return window.label;
}
