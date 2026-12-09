import { useAtomValue } from "@effect/atom-react";
import { replaceUsageAccountOrder } from "@t3tools/client-runtime/mtalk/usage/rows";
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
import { useState } from "react";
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
  const [errorOpen, setErrorOpen] = useState(false);
  const clockNow = useNowMinuteMs();
  const rowNow = Math.max(now, clockNow);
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
  const formatReadTime = (iso: string) => formatTime(iso, rowNow);
  const staleNote = usageRowStaleNote(
    row,
    limits.checkedAt,
    presentations,
    rowNow,
    formatReadTime,
    m,
  );
  const resetNote = usageRowResetNote(limits, rowNow, formatReadTime, m);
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
  return (
    <View
      className={
        state?.disabled
          ? "gap-3 rounded-xl bg-grouped-card p-4 opacity-50"
          : "gap-3 rounded-xl bg-grouped-card p-4"
      }
    >
      <View className="flex-row items-center justify-between gap-2">
        <Text selectable className="min-w-0 flex-1 text-sm font-t3-medium text-foreground">
          {email ?? row.name}
        </Text>
        {orderMenu}
      </View>
      <View className="flex-row flex-wrap gap-x-2">
        {row.secondaryLabel ? (
          <Text className="text-xs text-foreground-muted">{row.secondaryLabel}</Text>
        ) : null}
        {plan ? <Text className="text-xs text-foreground-muted">{plan}</Text> : null}
        {state?.creditBalance ? (
          <Text className="text-xs text-foreground-muted">{gt`${{ balance: formatUsageNumber(state.creditBalance, locale) }} credits`}</Text>
        ) : null}
      </View>
      {state && (state.success !== undefined || state.failed !== undefined) ? (
        <Text className="text-xs tabular-nums text-foreground-muted">{gt`${{ requests: formatUsageNumber((state.success ?? 0) + (state.failed ?? 0), locale) }} requests · ${{ failures: formatUsageNumber(state.failed ?? 0, locale) }} failed`}</Text>
      ) : null}
      {statusLabel ? (
        <Text
          selectable
          className={
            status === "off" ? "text-xs text-foreground-muted" : "text-xs text-danger-foreground"
          }
        >
          {status === "off" ? statusLabel : message || statusLabel}
        </Text>
      ) : null}
      <View className={staleNote ? "gap-3 opacity-60" : "gap-3"}>
        {limits.windows.map((window) => (
          <View key={window.id}>
            <WindowRow window={usageRowDisplayWindow(window, rowNow)} color={null} now={rowNow} />
          </View>
        ))}
        {resetNote ? <Text className="text-3xs text-foreground-muted">{resetNote}</Text> : null}
      </View>
      {limits.resetCredits && row.account?.redeem && !state?.disabled ? (
        <ResetCredits
          environmentId={row.account.redeem.environmentId}
          input={row.account.redeem.input}
          credits={limits.resetCredits}
          now={rowNow}
        />
      ) : null}
      <Text className="text-3xs text-foreground-muted">
        {row.sourceLabel} · <ReadingAge checkedAt={limits.checkedAt} />
      </Text>
      {staleNote ? <Text className="text-3xs text-warning-foreground">{staleNote}</Text> : null}
      {state?.cooldownUntil && Date.parse(state.cooldownUntil) > rowNow ? (
        <Text className="text-xs text-danger-foreground">{gt`Cooling down until ${{ time: formatTime(state.cooldownUntil, rowNow) }}`}</Text>
      ) : null}
      {row.hub &&
      (shownStatus !== null ||
        (state?.cooldownUntil && Date.parse(state.cooldownUntil) > rowNow)) ? (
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
  const { environmentId, order, canEdit } = useAtomValue(usageAccountOrderAtom);
  const groups = collectUsageAccountGroups(presentations, now, order);
  const m = useMessages();
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const save = async (driver: UsageAccountRow["driver"], rows: readonly UsageAccountRow[]) => {
    if (!environmentId || !canEdit || busy) return;
    setBusy(true);
    setError(null);
    const result = await update({
      environmentId,
      input: {
        patch: { usageAccountOrder: replaceUsageAccountOrder(order, driver, rows) },
      },
    });
    setError(usageCommandError(result, m));
    setBusy(false);
  };
  const move = (rows: readonly UsageAccountRow[], from: number, to: number) => {
    const next = [...rows];
    const row = next.splice(from, 1)[0];
    if (!row || to < 0 || to >= rows.length) return;
    next.splice(to, 0, row);
    void save(row.driver, next);
  };
  return groups.map(({ driver, rows, totals }) => (
    <View key={driver} className="gap-3">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <Text className="text-base font-t3-medium text-foreground">{PROVIDER_NAMES[driver]}</Text>
        <Button
          tone="text"
          size="compact"
          label={gt`Reset order`}
          disabled={!canEdit || busy || !order.some((entry) => entry.provider === driver)}
          onPress={() => void save(driver, [])}
        />
      </View>
      {error ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {error}
        </Text>
      ) : null}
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
      <View className={wide ? "flex-row flex-wrap gap-3" : "gap-3"}>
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
                      className="min-h-11 min-w-11 items-center justify-center"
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
  ));
}
