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
import {
  defaultSortDirection,
  sortUsageAccountRows,
  summarizeAccountCapabilities,
  type SortDirection,
  type UsageAccountSortKey,
} from "@t3tools/client-runtime/mtalk/usage/accountTable";
import { hubProviderForDriver } from "@t3tools/client-runtime/mtalk/usage/hubAccounts";
import { supportsHubCapabilityProbe } from "@t3tools/client-runtime/mtalk/usage/hubRouting";
import { moveUsageAccountOrder } from "@t3tools/client-runtime/mtalk/usage/rows";
import { usageCommandError } from "@t3tools/client-runtime/mtalk/usage/detection";
import { usageAccountOrderAtom, usageSourceAtoms } from "./state";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Menu } from "../../components/ui/Menu";
import { SymbolView } from "../../components/ui/AppSymbol";
import { HubAccountsButton } from "./HubAccounts";
import { HubRoutingSettings } from "./HubRouting";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  ProviderDriverKind,
  type EnvironmentId,
  type UsageLimitSourceId,
} from "@t3tools/contracts";
import { readEnvironmentScope } from "../../state/session";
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
  const badges = summarizeAccountCapabilities(
    {
      capabilities: state?.capabilities,
      keptForFable: state?.keptForFable,
    },
    m,
  );
  const allModels = state?.capabilities?.models ?? [];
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
            {state ? ` · ${gt`P${{ priority: state.priority }}`}` : ""}
            {state?.createdAt ? ` · ${gt`Added ${{ time: formatReadTime(state.createdAt) }}`}` : ""}
          </Text>
          {badges.length > 0 ? (
            <View className="flex-row flex-wrap gap-1">
              {badges.map((badge) => (
                <View
                  key={badge.id}
                  className={cn(
                    "rounded-md px-1.5 py-0.5",
                    badge.tone === "warning"
                      ? "bg-warning-surface"
                      : badge.tone === "accent"
                        ? "bg-accent/15"
                        : "bg-grouped-card-secondary",
                  )}
                >
                  <Text className="text-3xs text-foreground-secondary">{badge.label}</Text>
                </View>
              ))}
            </View>
          ) : null}
          {allModels.length > 0 ? (
            <Text className="font-mono text-3xs text-foreground-muted">
              {gt`Models: ${{ list: allModels.join(", ") }}`}
            </Text>
          ) : null}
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
  const [sortMode, setSortMode] = useState<UsageAccountSortKey | "custom">(
    savedOrder.length > 0 ? "custom" : "priority",
  );
  const [sortDir, setSortDir] = useState<SortDirection>("desc");
  const [showRouting, setShowRouting] = useState(false);
  const [selectedRoutingEnvId, setSelectedRoutingEnvId] = useState<EnvironmentId | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeNotice, setProbeNotice] = useState<string | null>(null);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const listHubAccounts = useAtomCommand(usageSourceAtoms.accounts, { reportFailure: false });
  const runHubCommand = useAtomCommand(usageSourceAtoms.accountCommand, { reportFailure: false });

  const canManageHubsOn = (envId: EnvironmentId) =>
    readEnvironmentScope(envId, AuthProvidersManageScope) &&
    readEnvironmentScope(envId, AuthSettingsWriteScope);

  const manageableEnvs = (() => {
    const list: { readonly environmentId: EnvironmentId; readonly label: string }[] = [];
    for (const [envId, presentation] of presentations) {
      const cfg = presentation.serverConfig as
        | { readonly mtalkHubRouting?: boolean; readonly mtalkHubAccounts?: boolean }
        | undefined;
      if (cfg?.mtalkHubRouting || cfg?.mtalkHubAccounts) {
        list.push({ environmentId: envId, label: presentation.entry.target.label });
      }
    }
    list.sort((left, right) => {
      const leftAuth = Number(canManageHubsOn(left.environmentId));
      const rightAuth = Number(canManageHubsOn(right.environmentId));
      if (leftAuth !== rightAuth) return rightAuth - leftAuth;
      return left.label.localeCompare(right.label);
    });
    return list;
  })();
  const manageableEnv =
    manageableEnvs.find((entry) => entry.environmentId === selectedRoutingEnvId) ??
    manageableEnvs[0] ??
    null;

  const connectedHubs = (() => {
    const map = new Map<
      string,
      {
        readonly environmentId: EnvironmentId;
        readonly sourceId: UsageLimitSourceId;
        readonly label: string;
        readonly drivers: Set<"claudeAgent" | "codex">;
      }
    >();
    for (const [envId, presentation] of presentations) {
      const sources = presentation.serverConfig?.usageLimitSources ?? [];
      for (const source of sources) {
        if (source.kind !== "cliproxy") continue;
        const drivers = new Set<"claudeAgent" | "codex">();
        for (const state of source.hubAccountStates ?? []) {
          if (state.driver === "claudeAgent" || state.driver === "codex") {
            drivers.add(state.driver);
          }
        }
        for (const account of source.accounts) {
          if (account.driver === "claudeAgent") {
            drivers.add("claudeAgent");
          } else if (account.driver === "codex") {
            drivers.add("codex");
          }
        }
        if (drivers.size === 0) continue;
        map.set(`${envId}:${source.id}`, {
          environmentId: envId,
          sourceId: source.id,
          label: source.label,
          drivers,
        });
      }
    }
    return [...map.values()];
  })();
  const probeableHubs = connectedHubs.filter((hub) => {
    const cfg = presentations.get(hub.environmentId)?.serverConfig as
      | { readonly mtalkHubCapabilityProbe?: boolean }
      | undefined;
    return supportsHubCapabilityProbe(cfg) && canManageHubsOn(hub.environmentId);
  });

  const probeAllFeatures = async () => {
    if (probing || probeableHubs.length === 0) return;
    setProbing(true);
    setProbeNotice(null);
    setError(null);
    let checkedAccounts = 0;
    let failedAccounts = 0;
    let rpcErrors = 0;
    let lastError: string | null = null;
    for (const hub of probeableHubs) {
      const listed = await listHubAccounts({
        environmentId: hub.environmentId,
        input: { sourceId: hub.sourceId },
      });
      if (listed._tag !== "Success") {
        rpcErrors += 1;
        lastError = usageCommandError(listed, m);
        continue;
      }
      const probed = await runHubCommand({
        environmentId: hub.environmentId,
        input: {
          sourceId: hub.sourceId,
          hubRevision: listed.value.hubRevision,
          action: "probeCapabilities",
        },
      });
      if (probed._tag === "Success") {
        const summary = probed.value.probeSummary;
        if (summary) {
          checkedAccounts += summary.checked;
          failedAccounts += summary.failed;
        } else if (probed.value.message) {
          checkedAccounts += 1;
        }
      } else {
        rpcErrors += 1;
        lastError = usageCommandError(probed, m);
      }
    }
    setProbing(false);
    if (rpcErrors > 0) {
      setError(lastError ?? gt`Could not reach ${{ count: rpcErrors }} hub(s).`);
    }
    if (checkedAccounts === 0 && failedAccounts > 0) {
      if (rpcErrors === 0) {
        setError(gt`Could not check features for ${{ count: failedAccounts }} account(s).`);
      } else {
        setProbeNotice(gt`Could not check features for ${{ count: failedAccounts }} account(s).`);
      }
    } else if (checkedAccounts > 0 && failedAccounts > 0) {
      setProbeNotice(
        gt`Checked features for ${{ checked: checkedAccounts }} account(s); ${{ failed: failedAccounts }} failed.`,
      );
    } else if (checkedAccounts > 0) {
      setProbeNotice(gt`Checked features for ${{ checked: checkedAccounts }} account(s).`);
    } else if (rpcErrors === 0) {
      setProbeNotice(gt`No active Codex or Claude accounts to check.`);
    }
  };

  const sortLabels: Record<UsageAccountSortKey | "custom", string> = {
    priority: gt`Priority`,
    recent: gt`Recently added`,
    name: gt`Name`,
    usage: gt`Usage left`,
    reset: gt`Soonest reset`,
    status: gt`Status`,
    custom: gt`Manual order`,
  };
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
      {groups.length > 0 || manageableEnv ? (
        <View className="flex-row flex-wrap items-center justify-between gap-2">
          {groups.some((group) => group.rows.length > 1) ? (
            <Menu
              accessibilityLabel={gt`Sort accounts`}
              actions={(
                ["priority", "recent", "name", "usage", "reset", "status", "custom"] as const
              ).map((key) => ({
                id: key,
                title: sortLabels[key],
                state: sortMode === key ? "on" : "off",
              }))}
              onPressAction={({ nativeEvent }) => {
                const next = nativeEvent.event as UsageAccountSortKey | "custom";
                setSortMode(next);
                if (next !== "custom") setSortDir(defaultSortDirection(next));
              }}
            >
              <Button
                tone="secondary"
                size="compact"
                label={gt`Sort: ${{ sort: sortLabels[sortMode] }}`}
                onPress={() => {}}
              />
            </Menu>
          ) : null}
          <View className="flex-row flex-wrap items-center gap-2">
            {probeableHubs.length > 0 ? (
              <Button
                tone="secondary"
                size="compact"
                disabled={probing}
                label={probing ? gt`Checking…` : gt`Check features`}
                onPress={() => void probeAllFeatures()}
              />
            ) : null}
            {manageableEnv ? (
              <Button
                tone="secondary"
                size="compact"
                label={showRouting ? gt`Hide routing` : gt`Routing`}
                onPress={() => setShowRouting((prev) => !prev)}
              />
            ) : null}
          </View>
        </View>
      ) : null}
      {showRouting && manageableEnv ? (
        <View className="gap-2">
          {manageableEnvs.length > 1 ? (
            <View className="flex-row flex-wrap items-center gap-1.5">
              {manageableEnvs.map((env) => (
                <Button
                  key={env.environmentId}
                  tone={env.environmentId === manageableEnv.environmentId ? "primary" : "secondary"}
                  size="compact"
                  label={env.label}
                  onPress={() => setSelectedRoutingEnvId(env.environmentId)}
                />
              ))}
            </View>
          ) : null}
          <HubRoutingSettings
            key={manageableEnv.environmentId}
            environmentId={manageableEnv.environmentId}
          />
        </View>
      ) : null}
      {groups.length > 0 && !hasUsageHost && sortMode === "custom" ? (
        <Text className="text-xs text-foreground-muted">{gt`Choose a usage host in Settings to save an account order.`}</Text>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {error}
        </Text>
      ) : null}
      {probeNotice ? <Text className="text-xs text-foreground-muted">{probeNotice}</Text> : null}
      {groups.map(({ driver, rows, totals }) => {
        const displayRows =
          sortMode === "custom" ? rows : sortUsageAccountRows(rows, sortMode, sortDir, now);
        const hubProvider = hubProviderForDriver(ProviderDriverKind.make(driver));
        const groupHubs =
          driver === "claudeAgent" || driver === "codex"
            ? connectedHubs.filter((hub) => hub.drivers.has(driver))
            : [];
        return (
          <View key={driver} className="gap-3">
            <View className="flex-row flex-wrap items-center justify-between gap-2">
              <Text className="text-base font-t3-medium text-foreground">
                {PROVIDER_NAMES[driver]}
              </Text>
              <View className="flex-row flex-wrap items-center gap-2">
                {hubProvider
                  ? groupHubs.map((groupHub) => (
                      <HubAccountsButton
                        key={`${groupHub.environmentId}:${groupHub.sourceId}`}
                        environmentId={groupHub.environmentId}
                        sourceId={groupHub.sourceId}
                        provider={hubProvider}
                        label={
                          groupHubs.length > 1 ? gt`Manage ${{ hub: groupHub.label }}` : gt`Manage`
                        }
                      />
                    ))
                  : null}
                {canEdit && sortMode === "custom" ? (
                  <Button
                    tone="text"
                    size="compact"
                    label={gt`Reset order`}
                    disabled={busy || !order.some((entry) => entry.provider === driver)}
                    onPress={() => void save(order.filter((entry) => entry.provider !== driver))}
                  />
                ) : null}
              </View>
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
              {displayRows.map((row, index) => (
                <View
                  key={row.key}
                  className={wide ? "min-w-[320px] flex-1 basis-[45%]" : undefined}
                >
                  <AccountRow
                    row={row}
                    presentations={presentations}
                    now={now}
                    orderMenu={
                      canEdit && sortMode === "custom" ? (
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
                              attributes: { disabled: busy || index === displayRows.length - 1 },
                            },
                          ]}
                          onPressAction={({ nativeEvent }) =>
                            move(displayRows, index, index + (nativeEvent.event === "up" ? -1 : 1))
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
        );
      })}
    </>
  );
}
