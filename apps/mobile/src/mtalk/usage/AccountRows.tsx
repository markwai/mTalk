import {
  compactCountdown,
  decidingWindow,
  isSpendWindow,
  labelWindows,
  sectionColumns,
  usageTone,
} from "@t3tools/client-runtime/mtalk/usage/compactWindows";
import { isPastReset } from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { cn } from "../../lib/cn";
import type { ServerProviderUsageWindow, UsageAccountOrder } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { usageCommandError } from "@t3tools/client-runtime/mtalk/usage/detection";
import { usageAccountOrderAtom } from "./state";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Menu } from "../../components/ui/Menu";
import { SymbolView } from "../../components/ui/AppSymbol";
import { HubAccountsButton } from "./HubAccounts";
import { useNowMinuteMs } from "../../lib/clock";
import { relativeTime } from "../../lib/time";
import {
  collectUsageAccountGroups,
  moveUsageAccountOrder,
  usagePoolSummary,
  usageRowDisplayWindow,
  usageRowLimits,
  usageRowResetNote,
  usageRowStaleNote,
  usageRowStatus,
  usageRowMessage,
  formatUsageNumber,
  type UsageAccountRow,
} from "@t3tools/client-runtime/mtalk/usage/rows";
import { T, useGT, useLocale, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useMessageTimeFormatter } from "../../features/threads/useMessageTimeFormatter";
import { ResetCredits, WindowRow } from "../../features/usage/UsageLimitsSection";

const PROVIDER_NAMES = { claudeAgent: "Claude", codex: "Codex", antigravity: "Gemini" };
function ReadingAge({ checkedAt }: { readonly checkedAt: string }) {
  const gt = useGT();
  const m = useMessages();
  const now = useNowMinuteMs();
  const age = relativeTime(checkedAt, now, m);
  return gt`Checked ${{ age }} ago`;
}
type Presentations = Parameters<typeof collectUsageAccountGroups>[0];

function compactAccount(
  row: UsageAccountRow,
  now: number,
  presentations: Presentations,
  formatTime: ReturnType<typeof useMessageTimeFormatter>,
  m: ReturnType<typeof useMessages>,
  gt: ReturnType<typeof useGT>,
) {
  const email = row.driver === "antigravity" ? undefined : (row.state?.email ?? row.account?.email);
  const limits = usageRowLimits(row, now);
  const quotas = limits.windows.filter((window) => !isSpendWindow(window));
  const status = usageRowStatus(row);
  const formatReadTime = (iso: string) => formatTime(iso, now);
  const staleNote = usageRowStaleNote(row, limits.checkedAt, presentations, now, formatReadTime, m);
  const resetNote = usageRowResetNote(limits, now, formatReadTime, m);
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
  return {
    status,
    statusLabel,
    staleNote,
    resetNote,
    warning: statusLabel ?? (quotas.length === 0 ? gt`No reading` : null),
    peak: Math.max(0, ...quotas.map((w) => w.usedPercent)),
    row,
    limits,
    quotas,
    groups: quotas.length ? labelWindows(quotas) : [],
    name: email ?? row.name,
    shortName: email?.split("@")[0] || row.name,
  };
}

const CELL = "w-[37px] shrink";
const RESET = "w-[45px]";
const FILL = { ok: "bg-emerald-500/35", warn: "bg-amber-500/45", out: "bg-red-500/60" };

function QuotaCell({
  window,
  deciding,
  muted,
}: {
  readonly window: ServerProviderUsageWindow | undefined;
  readonly deciding: boolean;
  readonly muted: boolean;
}) {
  if (!window) return <View className={CELL} />;
  const fill = Math.min(100, Math.max(0, window.usedPercent));
  return (
    <View className={cn(CELL, "overflow-hidden rounded-[3px] bg-foreground/10")}>
      <View
        className={cn(
          "absolute inset-y-0 left-0",
          muted ? "bg-foreground/20" : FILL[usageTone(fill)],
        )}
        style={{ width: `${fill}%` }}
      />
      <Text
        numberOfLines={1}
        adjustsFontSizeToFit
        className={cn(
          "px-1 text-right text-xs tabular-nums",
          muted ? "text-foreground-muted" : "text-foreground",
          deciding && "font-t3-bold",
        )}
      >
        {Math.floor(window.usedPercent)}
      </Text>
    </View>
  );
}

function OrderMenu({
  name,
  first,
  last,
  busy,
  canReset,
  move,
  reset,
}: {
  readonly name: string;
  readonly first: boolean;
  readonly last: boolean;
  readonly busy: boolean;
  readonly canReset: boolean;
  readonly move: (delta: number) => void;
  readonly reset: () => void;
}) {
  const gt = useGT();
  return (
    <Menu
      accessibilityLabel={gt`Reorder ${{ item: name }}`}
      actions={[
        {
          id: "up",
          title: gt`Move up`,
          image: "arrow.up",
          attributes: { disabled: busy || first },
        },
        {
          id: "down",
          title: gt`Move down`,
          image: "arrow.down",
          attributes: { disabled: busy || last },
        },
        {
          id: "reset",
          title: gt`Reset order`,
          attributes: {
            disabled: busy || !canReset,
          },
        },
      ]}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "reset") reset();
        else if (nativeEvent.event === "up" || nativeEvent.event === "down")
          move(nativeEvent.event === "up" ? -1 : 1);
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Reorder ${{ item: name }}`}
        disabled={busy}
        className="min-h-[44px] min-w-[44px] items-center justify-center android:min-h-[48px] android:min-w-[48px]"
      >
        <SymbolView name="ellipsis" size={18} tintColorClassName="accent-foreground-muted" />
      </Pressable>
    </Menu>
  );
}

function AccountRow({
  account,
  columns,
  showFullName,
  largeRows,
  formatTime,
  now,
  orderMenu,
}: {
  readonly orderMenu: React.ReactNode;
  readonly account: ReturnType<typeof compactAccount>;
  readonly columns: readonly string[];
  readonly showFullName: boolean;
  readonly largeRows: boolean;
  readonly formatTime: ReturnType<typeof useMessageTimeFormatter>;
  readonly now: number;
}) {
  const {
    row,
    limits,
    quotas,
    groups,
    name,
    shortName,
    status,
    statusLabel,
    staleNote,
    resetNote,
    warning,
  } = account;
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const [expanded, setExpanded] = useState(false);
  const [errorOpen, setErrorOpen] = useState(false);
  const state = row.state;
  const { message, fullError } = usageRowMessage(state, status !== null && status !== "off");
  const plan = row.account?.plan ?? state?.plan;
  const shown = [showFullName ? name : shortName, row.secondaryLabel].filter(Boolean).join(" · ");

  return (
    <View className={state?.disabled ? "opacity-60" : undefined}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={[
          name,
          row.secondaryLabel,
          warning,
          staleNote,
          resetNote,
          ...groups.flatMap(({ heading, windows }) =>
            windows.map(({ window }) =>
              [
                heading && !window.label.includes(heading) ? heading : null,
                gt`${{ label: window.label }}: ${{ used: Math.floor(window.usedPercent) }}% used`,
                formatResetsIn(usageRowDisplayWindow(window, now), now, m),
              ]
                .filter(Boolean)
                .join(", "),
            ),
          ),
        ]
          .filter(Boolean)
          .join(", ")}
        className={cn(
          "justify-center gap-1 active:opacity-60",
          largeRows || expanded ? "min-h-[44px] android:min-h-[48px]" : "min-h-[26px]",
        )}
        onPress={() => setExpanded(!expanded)}
      >
        {groups.length === 0 ? (
          <View className="flex-row flex-wrap items-center gap-x-2">
            <Text className="min-w-24 flex-1 text-sm" numberOfLines={1} ellipsizeMode="middle">
              {shown}
            </Text>
            <Text
              className={
                status === "off"
                  ? "text-xs text-foreground-muted"
                  : "text-xs text-danger-foreground"
              }
            >
              {warning}
            </Text>
          </View>
        ) : (
          groups.map(({ heading, windows }, index) => {
            const deciding = decidingWindow(windows.map(({ window }) => window));
            const countdown = deciding && compactCountdown(deciding.window, now);
            return (
              <View key={heading ?? ""} className="flex-row items-center gap-1.5">
                <Text
                  className={cn(
                    "min-w-20 flex-1 text-sm",
                    index > 0 && "pl-3 text-foreground-muted",
                    status !== null && "text-danger-foreground",
                  )}
                  numberOfLines={1}
                  ellipsizeMode="middle"
                >
                  {index === 0 ? [shown, heading].filter(Boolean).join(" · ") : heading}
                </Text>
                {index === 0 && (staleNote || resetNote) ? (
                  <SymbolView
                    name="clock"
                    size={12}
                    tintColorClassName="accent-warning-foreground"
                  />
                ) : null}
                {columns.map((column) => {
                  const window = windows.find((item) => item.label === column)?.window;
                  return (
                    <QuotaCell
                      key={column}
                      window={window}
                      deciding={window === deciding?.window}
                      muted={
                        staleNote !== null || (window !== undefined && isPastReset(window, now))
                      }
                    />
                  );
                })}
                <Text
                  className={cn(
                    RESET,
                    "text-right text-2xs tabular-nums",
                    deciding?.blocked
                      ? "font-t3-medium text-danger-foreground"
                      : "text-foreground/65",
                  )}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                >
                  {countdown ?? (deciding?.blocked ? "?" : null)}
                </Text>
              </View>
            );
          })
        )}
      </Pressable>
      {expanded ? (
        <View className="gap-3 rounded-xl bg-grouped-card p-3">
          <View className="flex-row items-center gap-2">
            <Text selectable className="min-w-0 flex-1 text-sm font-t3-medium text-foreground">
              {name}
            </Text>
            {orderMenu}
          </View>
          {staleNote ? <Text className="text-xs text-warning-foreground">{staleNote}</Text> : null}
          {resetNote ? <Text className="text-xs text-foreground-muted">{resetNote}</Text> : null}
          <View className="flex-row flex-wrap gap-x-2">
            {row.secondaryLabel ? (
              <Text className="text-xs text-foreground-muted">{row.secondaryLabel}</Text>
            ) : null}
            {plan ? <Text className="text-xs text-foreground-muted">{plan}</Text> : null}
            {state?.creditBalance ? (
              <Text className="text-xs text-foreground-muted">{gt`${{ balance: formatUsageNumber(state.creditBalance, locale) }} credits`}</Text>
            ) : null}
            {state?.keptForFable ? (
              <Text className="text-xs text-warning-foreground">{gt`Kept for Fable`}</Text>
            ) : null}
          </View>
          {state && (state.success !== undefined || state.failed !== undefined) ? (
            <Text className="text-xs tabular-nums text-foreground-muted">{gt`${{ requests: formatUsageNumber((state.success ?? 0) + (state.failed ?? 0), locale) }} requests · ${{ failures: formatUsageNumber(state.failed ?? 0, locale) }} failed`}</Text>
          ) : null}
          {statusLabel ? (
            <Text
              selectable
              className={
                status === "off"
                  ? "text-xs text-foreground-muted"
                  : "text-xs text-danger-foreground"
              }
            >
              {status === "off" ? statusLabel : message || statusLabel}
            </Text>
          ) : null}
          {quotas.length ? (
            <Text className="text-xs text-foreground-muted">
              <T>The table shows the percentage used. Details show what remains.</T>
            </Text>
          ) : null}
          <View className={staleNote ? "gap-3 opacity-60" : "gap-3"}>
            {limits.windows.map((window) => (
              <View key={window.id}>
                <WindowRow window={usageRowDisplayWindow(window, now)} color={null} now={now} />
              </View>
            ))}
          </View>
          {limits.resetCredits && row.account?.redeem && !state?.disabled ? (
            <ResetCredits
              environmentId={row.account.redeem.environmentId}
              input={row.account.redeem.input}
              credits={limits.resetCredits}
              now={now}
            />
          ) : null}
          <Text className="text-3xs text-foreground-muted">
            {row.sourceLabel} · <ReadingAge checkedAt={limits.checkedAt} />
          </Text>
          {row.holders?.length ? (
            <Text className="text-3xs text-foreground-muted">{gt`Account on ${{ macs: row.holders.map((holder) => holder.label).join(", ") }}`}</Text>
          ) : null}
          {state?.cooldownUntil && Date.parse(state.cooldownUntil) > now ? (
            <Text className="text-xs text-danger-foreground">{gt`Cooling down until ${{ time: formatTime(state.cooldownUntil, now) }}`}</Text>
          ) : null}
          {row.hub &&
          (status !== null || (state?.cooldownUntil && Date.parse(state.cooldownUntil) > now)) ? (
            <HubAccountsButton
              environmentId={row.hub.environmentId}
              sourceId={row.hub.sourceId}
              label={gt`Manage in ${{ hub: row.hub.label }} on ${{ mac: row.hub.mac }}`}
            />
          ) : null}
          {fullError ? (
            <Button
              tone="text"
              label={gt`Full error`}
              accessibilityLabel={gt`Full error`}
              accessibilityState={{ expanded: errorOpen }}
              onPress={() => setErrorOpen(!errorOpen)}
            />
          ) : null}
          {errorOpen && fullError ? (
            <Text selectable className="font-mono text-xs text-danger-foreground">
              {fullError}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
export function UsageAccountRows({
  presentations,
  now,
  largeRows,
}: {
  readonly largeRows: boolean;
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
  const formatTime = useMessageTimeFormatter();
  const [collapsed, setCollapsed] = useState<readonly UsageAccountRow["driver"][]>([]);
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
  if (!groups.length) return null;
  return (
    <View className="gap-3">
      {error ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <View className="rounded-2xl border border-foreground/15 bg-card px-3 pb-2">
        {groups.map(({ driver, rows, totals }) => {
          const accounts = rows.map((row) =>
            compactAccount(row, now, presentations, formatTime, m, gt),
          );
          const columns = sectionColumns(
            accounts.flatMap(({ groups }) => groups.map((group) => group.windows)),
          );
          const closed = collapsed.includes(driver);
          const canReset = order.some((entry) => entry.provider === driver);
          return (
            <View key={driver}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={PROVIDER_NAMES[driver]}
                accessibilityValue={
                  closed
                    ? {
                        text: accounts
                          .map(({ name, row, warning, staleNote, resetNote, peak }) =>
                            [
                              name,
                              row.secondaryLabel,
                              warning ??
                                gt`${{ label: PROVIDER_NAMES[driver] }}: ${{ used: Math.floor(peak) }}% used`,
                              staleNote,
                              resetNote,
                            ]
                              .filter(Boolean)
                              .join(", "),
                          )
                          .join(". "),
                      }
                    : undefined
                }
                accessibilityState={{ expanded: !closed }}
                onPress={() =>
                  setCollapsed(
                    closed ? collapsed.filter((id) => id !== driver) : [...collapsed, driver],
                  )
                }
                className="min-h-[44px] flex-row items-center gap-1.5 active:opacity-60 android:min-h-[48px]"
              >
                <View className="min-w-20 flex-1 flex-row items-center gap-1">
                  <SymbolView
                    name={closed ? "chevron.right" : "chevron.down"}
                    size={11}
                    tintColorClassName="accent-icon-muted"
                  />
                  <Text
                    className="shrink font-t3-bold text-xs tracking-widest uppercase text-foreground/65"
                    numberOfLines={1}
                    adjustsFontSizeToFit
                  >
                    {PROVIDER_NAMES[driver]}
                  </Text>
                </View>
                {closed ? (
                  <View className="max-w-[65%] flex-row flex-wrap justify-end gap-1">
                    {accounts.map(({ row, warning, staleNote, resetNote, peak }) => (
                      <View
                        key={row.key}
                        className={cn(
                          "size-2 rounded-full",
                          warning
                            ? "border border-danger-foreground"
                            : staleNote || resetNote
                              ? "bg-foreground-muted/50"
                              : FILL[usageTone(peak)],
                        )}
                      />
                    ))}
                  </View>
                ) : (
                  <>
                    {columns.map((column) => (
                      <Text
                        key={column}
                        className={cn(CELL, "text-right text-2xs text-foreground/65")}
                        numberOfLines={1}
                        adjustsFontSizeToFit
                      >
                        {column}
                      </Text>
                    ))}
                    <View className={cn(RESET, "items-end")}>
                      <SymbolView name="timer" size={14} tintColorClassName="accent-icon-muted" />
                    </View>
                  </>
                )}
              </Pressable>
              {closed
                ? totals.map((window) => (
                    <Text
                      key={`${window.kind}:${window.id}`}
                      className="pb-1 text-xs tabular-nums text-foreground-muted"
                    >
                      {usagePoolSummary(window, now, m)}
                    </Text>
                  ))
                : accounts.map((account, index) => (
                    <AccountRow
                      key={account.row.key}
                      account={account}
                      largeRows={largeRows}
                      columns={columns}
                      showFullName={accounts.some(
                        (other) => other !== account && other.shortName === account.shortName,
                      )}
                      formatTime={formatTime}
                      now={now}
                      orderMenu={
                        canEdit ? (
                          <OrderMenu
                            name={account.name}
                            first={index === 0}
                            last={index === rows.length - 1}
                            busy={busy}
                            canReset={canReset}
                            reset={() =>
                              void save(order.filter((entry) => entry.provider !== driver))
                            }
                            move={(delta) =>
                              void save(moveUsageAccountOrder(order, rows, index, index + delta))
                            }
                          />
                        ) : null
                      }
                    />
                  ))}
            </View>
          );
        })}
      </View>
      {!hasUsageHost ? (
        <Text className="text-xs text-foreground-muted">{gt`Choose a usage host in Settings to save an account order.`}</Text>
      ) : null}
    </View>
  );
}
