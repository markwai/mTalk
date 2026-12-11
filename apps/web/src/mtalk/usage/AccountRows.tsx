import { useAtomValue } from "@effect/atom-react";
import { useRef, useState } from "react";
import { moveUsageAccountOrder } from "@t3tools/client-runtime/mtalk/usage/rows";
import { usageCommandError } from "@t3tools/client-runtime/mtalk/usage/detection";
import { usageAccountOrderAtom } from "./state";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { AccountOrderSection, OrderedAccount } from "./AccountOrder";
import { HubAccountsButton } from "./HubAccounts";
import { useNowMinute } from "../../hooks/useNowMinute";
import {
  ProviderDriverKind,
  type ServerProviderUsageWindow,
  type UsageAccountOrder,
} from "@t3tools/contracts";
import {
  collectUsageAccountGroups,
  usagePoolSummary,
  usagePaceLabel,
  usageRowDisplayWindow,
  usageRowLimits,
  usageRowResetNote,
  usageRowStaleNote,
  usageRowStatus,
  usageRowMessage,
  formatUsageNumber,
  type UsageAccountRow,
} from "@t3tools/client-runtime/mtalk/usage/rows";
import { paceOf, paceRemainingPercent, remainingPercent } from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { barColor, ResetCredits, usePaceMark } from "../../components/usage/UsageLimits";
import { Button } from "../../components/ui/button";
import { Collapsible, CollapsibleTrigger, CollapsiblePanel } from "../../components/ui/collapsible";
import { usePrimarySettings } from "../../hooks/useSettings";
import {
  formatDayAwareTimestamp,
  formatRelativeTimeLabel,
  formatUpcomingTimestamp,
} from "../../timestampFormat";

export const PROVIDER_NAMES = { claudeAgent: "Claude", codex: "Codex", antigravity: "Gemini" };
function ReadingAge({ checkedAt }: { readonly checkedAt: string }) {
  const gt = useGT();
  const m = useMessages();
  const minute = useNowMinute();
  const age = formatRelativeTimeLabel(checkedAt, Date.parse(`${minute}:00Z`), m);
  return gt`Checked ${{ age }}`;
}
function CompactWindow({
  window,
  color,
  now,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly color: string;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsIn = formatResetsIn(window, now, m);
  const pace = paceOf(window, now);
  const [barRef, paceMark] = usePaceMark(timeLeft);
  const label = window.label;
  const summary =
    timeLeft === null
      ? resetsIn
        ? gt`${{ label }}: ${{ remaining }}% left, ${{ resetsIn }}`
        : gt`${{ label }}: ${{ remaining }}% left`
      : resetsIn
        ? gt`${{ label }}: ${{ remaining }}% left, ${{ timeLeft }}% of the window left, ${{ resetsIn }}`
        : gt`${{ label }}: ${{ remaining }}% left, ${{ timeLeft }}% of the window left`;
  const accessibilitySummary = pace
    ? gt`${{ summary }}, ${{ paceLabel: usagePaceLabel(pace, m) }}`
    : summary;
  return (
    <div className="space-y-1" role="img" aria-label={accessibilitySummary}>
      <div className="flex items-baseline justify-between gap-2 text-2xs">
        <span className="break-words text-muted-foreground">{window.label}</span>
        <span className="shrink-0 tabular-nums">{gt`${{ remaining }}% left`}</span>
      </div>
      <div ref={barRef} className="relative h-1.5">
        <div className="h-full overflow-hidden rounded-full bg-muted" style={paceMark?.gap}>
          <div
            className="h-full rounded-full"
            style={{ width: `${remaining}%`, backgroundColor: color }}
          />
        </div>
        {paceMark ? (
          <span
            aria-hidden
            className="absolute inset-y-0 w-0.5 -translate-x-1/2 rounded-full bg-foreground"
            style={paceMark.tick}
          />
        ) : null}
      </div>
      <div className="flex flex-wrap justify-between gap-x-3 text-3xs text-muted-foreground">
        <span>{pace ? usagePaceLabel(pace, m) : ""}</span>
        <span>{resetsIn}</span>
      </div>
    </div>
  );
}
type Presentations = Parameters<typeof collectUsageAccountGroups>[0];

function AccountRow({
  row,
  presentations,
  now,
}: {
  readonly row: UsageAccountRow;
  readonly presentations: Presentations;
  readonly now: number;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const clockMinute = useNowMinute();
  const rowNow = Math.max(now, Date.parse(`${clockMinute}:00Z`));
  const state = row.state;
  const shownStatus = usageRowStatus(row);
  const { message, fullError } = usageRowMessage(
    state,
    shownStatus !== null && shownStatus !== "off",
  );
  const email = row.driver === "antigravity" ? undefined : (state?.email ?? row.account?.email);
  const plan = row.account?.plan ?? state?.plan;
  const limits = usageRowLimits(row, rowNow);
  const status = usageRowStatus(row);
  const formatTime = (iso: string) =>
    formatDayAwareTimestamp(iso, timestampFormat, rowNow, undefined, m);
  const staleNote = usageRowStaleNote(row, limits.checkedAt, presentations, rowNow, formatTime, m);
  const resetNote = usageRowResetNote(limits, rowNow, formatTime, m);
  const statusLabel =
    status === "off"
      ? gt`Off`
      : status === "error"
        ? gt`Error`
        : status === "unavailable"
          ? gt`Unavailable`
          : status === "attention"
            ? gt`Needs attention`
            : null;
  const color = barColor(ProviderDriverKind.make(row.driver));
  return (
    <article
      className={state?.disabled ? "rounded-xl border p-4 opacity-50" : "rounded-xl border p-4"}
    >
      <div className="space-y-3">
        <div className="min-w-0 space-y-0.5">
          <div className="text-sm break-words font-medium [overflow-wrap:anywhere]">
            {email ?? row.name}
          </div>
          <div className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
            {row.secondaryLabel ? <span>{row.secondaryLabel}</span> : null}
            {plan ? <span>{plan}</span> : null}
            {state?.creditBalance ? (
              <span>{gt`${{ balance: formatUsageNumber(state.creditBalance, locale) }} credits`}</span>
            ) : null}
            {state?.keptForFable ? (
              <span className="text-warning">
                <T>Kept for Fable</T>
              </span>
            ) : null}
          </div>
          {statusLabel ? (
            <p
              className={
                status === "off"
                  ? "text-xs text-muted-foreground"
                  : "text-xs break-words text-destructive"
              }
            >
              {status === "off" ? statusLabel : message || statusLabel}
            </p>
          ) : null}
          <p className="text-3xs text-muted-foreground">
            {row.sourceLabel} · <ReadingAge checkedAt={limits.checkedAt} />
          </p>
          {row.holders?.length ? (
            <p className="text-3xs text-muted-foreground">{gt`Account on ${{ macs: row.holders.map((holder) => holder.label).join(", ") }}`}</p>
          ) : null}
          {staleNote ? <p className="text-3xs text-warning">{staleNote}</p> : null}
        </div>
        <div className={staleNote ? "space-y-3 opacity-60" : "space-y-3"}>
          {limits.windows.map((window) => (
            <CompactWindow
              key={window.id}
              window={usageRowDisplayWindow(window, rowNow)}
              color={color}
              now={rowNow}
            />
          ))}
          {resetNote ? <p className="text-3xs text-muted-foreground">{resetNote}</p> : null}
        </div>
        {state && (state.success !== undefined || state.failed !== undefined) ? (
          <div className="text-xs text-muted-foreground tabular-nums md:text-right">
            <p>{gt`${{ requests: formatUsageNumber((state.success ?? 0) + (state.failed ?? 0), locale) }} requests`}</p>
            <p>{gt`${{ failures: formatUsageNumber(state.failed ?? 0, locale) }} failed`}</p>
          </div>
        ) : (
          <span />
        )}
      </div>
      {limits.resetCredits && row.account?.redeem && !state?.disabled ? (
        <div className="mt-3">
          <ResetCredits
            environmentId={row.account.redeem.environmentId}
            input={row.account.redeem.input}
            credits={limits.resetCredits}
            now={rowNow}
          />
        </div>
      ) : null}
      {state?.cooldownUntil && Date.parse(state.cooldownUntil) > rowNow ? (
        <p className="mt-1 text-xs text-destructive">{gt`Cooling down until ${{ time: formatUpcomingTimestamp(state.cooldownUntil, timestampFormat, rowNow, undefined, m) }}`}</p>
      ) : null}
      {row.hub ? (
        <HubAccountsButton
          showButton={
            shownStatus !== null ||
            !!(state?.cooldownUntil && Date.parse(state.cooldownUntil) > rowNow)
          }
          environmentId={row.hub.environmentId}
          sourceId={row.hub.sourceId}
          label={gt`Manage in ${{ hub: row.hub.label }} on ${{ mac: row.hub.mac }}`}
        />
      ) : null}
      {fullError ? (
        <Collapsible>
          <CollapsibleTrigger render={<Button size="micro" variant="ghost" />}>
            <T>Full error</T>
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <pre className="py-2 text-xs select-text whitespace-pre-wrap break-words text-destructive [overflow-wrap:anywhere]">
              {fullError}
            </pre>
          </CollapsiblePanel>
        </Collapsible>
      ) : null}
    </article>
  );
}
export function UsageAccountRows({
  presentations,
  now,
}: {
  readonly presentations: Presentations;
  readonly now: number;
}) {
  const {
    environmentId,
    order: savedOrder,
    canEdit,
    hasUsageHost,
  } = useAtomValue(usageAccountOrderAtom);
  const [pending, setPending] = useState<{
    environmentId: typeof environmentId;
    order: UsageAccountOrder;
    base: string;
  } | null>(null);
  const saved = JSON.stringify(savedOrder);
  // Any change to the saved order ends the optimistic view: ours echoed, or another writer won.
  const settled = pending !== null && saved !== pending.base;
  const order = pending?.environmentId === environmentId && !settled ? pending.order : savedOrder;
  if (pending && (pending.environmentId !== environmentId || settled)) setPending(null);
  const groups = collectUsageAccountGroups(presentations, now, order);
  const m = useMessages();
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const save = async (next: UsageAccountOrder) => {
    if (!environmentId || !canEdit || saving.current) return;
    saving.current = true;
    setBusy(true);
    setPending({ environmentId, order: next, base: saved });
    setError(null);
    const result = await update({
      environmentId,
      input: { patch: { usageAccountOrder: next } },
    });
    const failure = usageCommandError(result, m);
    if (result._tag !== "Success") setPending(null);
    setError(failure);
    saving.current = false;
    setBusy(false);
  };
  const move = (rows: readonly UsageAccountRow[], from: number, to: number) =>
    void save(moveUsageAccountOrder(order, rows, from, to));
  return (
    <>
      {!hasUsageHost ? (
        <p className="text-xs text-muted-foreground">{gt`Choose a usage host in Settings to save an account order.`}</p>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {groups.map(({ driver, rows, totals }) => (
        <section key={driver} className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-medium">{PROVIDER_NAMES[driver]}</h2>
            {canEdit ? (
              <Button
                size="sm"
                variant="ghost"
                aria-disabled={busy || !order.some((entry) => entry.provider === driver)}
                onClick={() => {
                  if (!busy && order.some((entry) => entry.provider === driver))
                    void save(order.filter((entry) => entry.provider !== driver));
                }}
              >
                {gt`Reset order`}
              </Button>
            ) : null}
          </div>
          {totals.length ? (
            <div className="space-y-1 text-xs text-muted-foreground tabular-nums">
              {totals.map((window) => (
                <p key={`${window.kind}:${window.id}`}>{usagePoolSummary(window, now, m)}</p>
              ))}
            </div>
          ) : null}
          <AccountOrderSection
            rows={rows}
            disabled={!canEdit || busy}
            onMove={(from, to) => move(rows, from, to)}
          >
            {rows.map((row, index) => (
              <OrderedAccount
                key={row.key}
                row={row}
                index={index}
                count={rows.length}
                canEdit={canEdit}
                disabled={busy}
                onMove={(from, to) => move(rows, from, to)}
              >
                <AccountRow row={row} presentations={presentations} now={now} />
              </OrderedAccount>
            ))}
          </AccountOrderSection>
        </section>
      ))}
    </>
  );
}
