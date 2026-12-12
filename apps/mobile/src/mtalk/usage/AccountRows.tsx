import {
  compactCountdown,
  decidingWindow,
  isSpendWindow,
  labelWindows,
  usageTone,
} from "@t3tools/client-runtime/mtalk/usage/compactWindows";
import { isPastReset } from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { cn } from "../../lib/cn";
import type { UsageAccountOrder } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { moveUsageAccountOrder } from "@t3tools/client-runtime/mtalk/usage/rows";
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
import { useGT, useLocale, useMessages } from "gt-react-native";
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

function AccountRow({
  row,
  presentations,
  now,
  orderMenu,
}: {
  readonly orderMenu: React.ReactNode;
  readonly row: UsageAccountRow;
  readonly presentations: Presentations;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const formatTime = useMessageTimeFormatter();
  const [expanded, setExpanded] = useState(false);
  const [errorOpen, setErrorOpen] = useState(false);
  const state = row.state;
  const status = usageRowStatus(row);
  const { message, fullError } = usageRowMessage(state, status !== null && status !== "off");
  const email = row.driver === "antigravity" ? undefined : (state?.email ?? row.account?.email);
  const plan = row.account?.plan ?? state?.plan;
  const limits = usageRowLimits(row, now);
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
  const quotas = limits.windows.filter((window) => !isSpendWindow(window));
  const groups = quotas.length ? labelWindows(quotas) : [];
  const name = [email ?? row.name, row.secondaryLabel].filter(Boolean).join(" · ");
  const warning = statusLabel ?? (quotas.length === 0 ? gt`No reading` : null);
  return (
    <View className={cn("rounded-xl bg-grouped-card", state?.disabled && "opacity-60")}>
      <View className="flex-row items-center gap-1 px-3">
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityLabel={[
            name,
            warning,
            staleNote,
            resetNote,
            ...quotas.map((window) =>
              [
                gt`${{ label: window.label }}: ${{ used: Math.floor(window.usedPercent) }}% used`,
                formatResetsIn(usageRowDisplayWindow(window, now), now, m),
              ]
                .filter(Boolean)
                .join(", "),
            ),
          ]
            .filter(Boolean)
            .join(", ")}
          className="min-h-[44px] min-w-0 flex-1 flex-row items-center gap-2 py-2 active:opacity-70"
          onPress={() => setExpanded(!expanded)}
        >
          <View className="min-w-0 flex-1 gap-1">
            <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1">
              <Text
                className="min-w-24 flex-1 text-sm font-t3-medium text-foreground"
                numberOfLines={1}
                ellipsizeMode="middle"
              >
                {name}
              </Text>
              {warning ? (
                <Text
                  className={
                    status === "off"
                      ? "text-xs text-foreground-muted"
                      : "text-xs text-danger-foreground"
                  }
                >
                  {warning}
                </Text>
              ) : null}
              {groups.map(({ heading, windows }) => {
                const deciding = decidingWindow(windows.map(({ window }) => window));
                const countdown = deciding && compactCountdown(deciding.window, now);
                return (
                  <View
                    key={heading ?? ""}
                    className={cn(
                      "max-w-full flex-row flex-wrap items-center gap-x-1.5 gap-y-1",
                      heading && "w-full",
                    )}
                  >
                    {heading ? (
                      <Text className="min-w-0 flex-1 text-xs text-foreground-secondary">
                        {heading}
                      </Text>
                    ) : null}
                    {windows.map(({ window, label }) => {
                      const tone = usageTone(window.usedPercent);
                      return (
                        <View
                          key={window.id}
                          className={cn(
                            "max-w-full flex-row items-center gap-1 rounded-md px-1.5 py-0.5",
                            staleNote || isPastReset(window, now)
                              ? "bg-subtle"
                              : tone === "out"
                                ? "bg-red-500/15"
                                : tone === "warn"
                                  ? "bg-amber-500/15"
                                  : "bg-emerald-500/15",
                          )}
                        >
                          <Text className="shrink text-xs text-foreground-muted" numberOfLines={1}>
                            {label}
                          </Text>
                          <Text
                            className={cn(
                              "text-xs tabular-nums text-foreground",
                              window === deciding?.window && "font-t3-bold",
                            )}
                          >
                            {Math.floor(window.usedPercent)}%
                          </Text>
                        </View>
                      );
                    })}
                    <View className="min-w-14 flex-row items-center justify-end gap-0.5">
                      {countdown || deciding?.blocked ? (
                        <SymbolView name="timer" size={12} tintColorClassName="accent-icon-muted" />
                      ) : null}
                      <Text
                        className={cn(
                          "text-xs tabular-nums",
                          deciding?.blocked ? "text-danger-foreground" : "text-foreground-muted",
                        )}
                      >
                        {countdown ?? (deciding?.blocked ? "?" : null)}
                      </Text>
                    </View>
                  </View>
                );
              })}
            </View>
            {staleNote ? (
              <Text className="text-xs text-warning-foreground">{staleNote}</Text>
            ) : null}
            {resetNote ? <Text className="text-xs text-foreground-muted">{resetNote}</Text> : null}
          </View>
          <SymbolView
            name={expanded ? "chevron.up" : "chevron.down"}
            size={12}
            tintColorClassName="accent-icon-muted"
          />
        </Pressable>
        {orderMenu}
      </View>
      {expanded ? (
        <View className="gap-3 border-t border-border-subtle p-4">
          <Text selectable className="text-sm font-t3-medium text-foreground">
            {email ?? row.name}
          </Text>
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
  wide = false,
}: {
  readonly presentations: Presentations;
  readonly now: number;
  readonly wide?: boolean;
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
      {groups.length > 0 && !hasUsageHost ? (
        <Text className="text-xs text-foreground-muted">{gt`Choose a usage host in Settings to save an account order.`}</Text>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {error}
        </Text>
      ) : null}
      {groups.map(({ driver, rows, totals }) => (
        <View key={driver} className="gap-3">
          <View className="flex-row flex-wrap items-center justify-between gap-2">
            <Text className="text-base font-t3-medium text-foreground">
              {PROVIDER_NAMES[driver]}
            </Text>
            {canEdit ? (
              <Button
                tone="text"
                size="compact"
                label={gt`Reset order`}
                disabled={busy || !order.some((entry) => entry.provider === driver)}
                onPress={() => void save(order.filter((entry) => entry.provider !== driver))}
              />
            ) : null}
          </View>
          {totals.length ? (
            <View className="gap-1">
              {totals.map((window) => (
                <Text
                  key={`${window.kind}:${window.id}`}
                  className="text-xs tabular-nums text-foreground-muted"
                >
                  {usagePoolSummary(window, now, m)}
                </Text>
              ))}
            </View>
          ) : null}
          <View className={wide ? "flex-row flex-wrap items-start gap-2" : "gap-1.5"}>
            {rows.map((row, index) => (
              <View key={row.key} className={wide ? "min-w-[320px] flex-1 basis-[45%]" : undefined}>
                <AccountRow
                  row={row}
                  presentations={presentations}
                  now={now}
                  orderMenu={
                    canEdit ? (
                      <Menu
                        accessibilityLabel={gt`Reorder ${{ item: row.name }}`}
                        actions={[
                          {
                            id: "up",
                            title: gt`Move up`,
                            image: "arrow.up",
                            attributes: { disabled: busy || index === 0 },
                          },
                          {
                            id: "down",
                            title: gt`Move down`,
                            image: "arrow.down",
                            attributes: { disabled: busy || index === rows.length - 1 },
                          },
                        ]}
                        onPressAction={({ nativeEvent }) =>
                          move(rows, index, index + (nativeEvent.event === "up" ? -1 : 1))
                        }
                      >
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={gt`Reorder ${{ item: row.name }}`}
                          disabled={busy}
                          className="min-h-[44px] min-w-[44px] items-center justify-center"
                        >
                          <SymbolView
                            name="ellipsis"
                            size={18}
                            tintColorClassName="accent-foreground-muted"
                          />
                        </Pressable>
                      </Menu>
                    ) : null
                  }
                />
              </View>
            ))}
          </View>
        </View>
      ))}
    </>
  );
}
