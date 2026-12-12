import { codexSignInRef } from "@t3tools/shared/mtalk/usage/sources";
import {
  refreshHubs,
  codexSignInPrompt,
  codexSignInView,
  type CodexSignInIntent,
} from "@t3tools/client-runtime/mtalk/usage/codexFleet";
import { useMessageTimeFormatter } from "../../features/threads/useMessageTimeFormatter";
import { useNowMinuteMs } from "../../lib/clock";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type {
  EnvironmentId,
  HubAccount,
  HubAccountsCommand,
  HubAccountsSnapshot,
  HubRoutingSnapshot,
  HubSignIn,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import {
  hubRoutingReasonLabel,
  supportsHubCapabilityProbe,
  supportsHubRouting,
} from "@t3tools/client-runtime/mtalk/usage/hubRouting";
import {
  hubAccountsForProvider,
  hubAccountSections,
  hubAccountConfirmation,
  hubAccountDetails,
  hubAccountName,
  hubCooldownLabel,
  hubProviderLabel,
  hubCooldownCurrent,
  hubWaitingProviders,
  pollHubSignIns,
  type HubAccountProvider,
  type HubAccountAction,
} from "@t3tools/client-runtime/mtalk/usage/hubAccounts";
import {
  defaultSortDirection,
  hubAccountRemainingPercent,
  matchHubSourceAccount,
  sortHubAccounts,
  summarizeAccountCapabilities,
  type SortDirection,
  type UsageAccountSortKey,
} from "@t3tools/client-runtime/mtalk/usage/accountTable";
import { usageCommandError } from "@t3tools/client-runtime/mtalk/usage/detection";
import { T, useGT, useMessages } from "gt-react-native";
import * as Clipboard from "expo-clipboard";
import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useProviderAccountEnvironments } from "../../features/settings/useProviderAccountEnvironments";
import { SettingsScreen } from "../../features/settings/components/SettingsScreen";
import { useStableCallback } from "../../lib/useStableCallback";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { usageSourceAtoms } from "./state";

export function CodexIdentity({
  email,
  workspace,
}: {
  email: string;
  workspace: string | undefined;
}) {
  const gt = useGT();
  const [show, setShow] = useState(false);
  return (
    <Pressable
      className="min-h-11 min-w-0 shrink justify-center"
      accessibilityRole="button"
      accessibilityHint={show ? gt`Hides the account email` : gt`Reveals the account email`}
      onPress={() => setShow(!show)}
    >
      <Text className="text-sm text-foreground">
        {show ? email : "••••••@••••••"} {workspace?.slice(0, 8)}
      </Text>
    </Pressable>
  );
}

export function HubAccountsButton({
  environmentId,
  sourceId,
  label,
  startRevision,
  hubLabel,
  intent,
  provider,
}: {
  readonly environmentId: EnvironmentId;
  readonly sourceId: UsageLimitSourceId;
  readonly intent?: CodexSignInIntent;
  readonly label?: string;
  readonly startRevision?: string;
  readonly hubLabel?: string;
  readonly provider?: HubAccountProvider;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.mtalkHubAccounts,
  );
  const m = useMessages();
  const command = useAtomCommand(usageSourceAtoms.accountCommand, { reportFailure: false });
  const refreshFleet = useAtomRefresh(refreshHubs);
  const [busy, setBusy] = useState(false);
  if (!supported) return null;
  const title = label ?? gt`Accounts`;
  async function open() {
    if (busy) return;
    if (startRevision && provider) {
      setBusy(true);
      const result = await command({
        environmentId,
        input: { action: "start", provider, sourceId, hubRevision: startRevision },
      });
      setBusy(false);
      if (result._tag !== "Success") {
        refreshFleet();
        Dialog.alert(title, usageCommandError(result, m) ?? gt`Refresh`);
        return;
      }
    }
    navigation.dispatch(
      StackActions.push("SettingsHubAccounts", {
        environmentId,
        sourceId,
        ...(provider ? { provider } : {}),
        ...(intent ? { intent } : {}),
      }),
    );
  }
  return (
    <Button
      label={title}
      accessibilityLabel={[title, intent?.name, intent?.hub ?? hubLabel]
        .filter(Boolean)
        .join(" · ")}
      tone={startRevision ? "primary" : "text"}
      loading={busy}
      onPress={() => void open()}
    />
  );
}

function PendingSignIn({
  session,
  target,
  busy,
  run,
}: {
  readonly session: HubSignIn;
  readonly target: HubAccount | undefined;
  readonly busy: boolean;
  readonly run: (
    command:
      | { action: "callback"; sessionId: string; redirectUrl: string }
      | { action: "cancel"; sessionId: string },
  ) => Promise<void>;
}) {
  const gt = useGT();
  const [pasted, setPasted] = useState("");
  const formatTime = useMessageTimeFormatter();
  const [linkError, setLinkError] = useState(false);
  const [copied, setCopied] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears transient clipboard feedback after a successful copy
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <View className="gap-3 rounded-xl bg-grouped-card p-4">
      <Text className="text-sm text-foreground">
        {target ? (
          gt`Sign in as ${{ account: hubAccountName(target) }}.`
        ) : session.targetId ? (
          <T>Sign in with the account you selected on this hub.</T>
        ) : (
          <T>
            Sign in as the new account. If your browser is signed in to one already on this hub, use
            a private window.
          </T>
        )}
      </Text>
      <Text className="text-xs text-foreground-muted">{gt`Waiting for ${{ provider: hubProviderLabel(session.provider) }} sign-in. Expires at ${{ time: formatTime(session.expiresAt) }}.`}</Text>
      {session.url ? (
        <>
          <Text selectable numberOfLines={2} className="text-xs text-foreground-muted">
            {session.url}
          </Text>
          <View className="flex-row gap-2">
            <Button
              label={gt`Open`}
              onPress={async () => {
                setLinkError(!(await tryOpenExternalUrl(session.url!, "provider-auth")));
              }}
            />
            <Button
              label={copied ? gt`Copied` : gt`Copy`}
              onPress={async () => {
                setLinkError(false);
                setCopied(false);
                await Clipboard.setStringAsync(session.url!).then(
                  () => setCopied(true),
                  () => setLinkError(true),
                );
              }}
            />
          </View>
        </>
      ) : null}
      {linkError ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          <T>Could not open or copy the link. Select and copy it into your browser.</T>
        </Text>
      ) : null}
      <AppTextInput
        className="min-h-11 rounded-xl border border-border-subtle px-3 text-foreground"
        accessibilityLabel={gt`Paste the address the browser ended on`}
        placeholder={gt`Paste the address the browser ended on`}
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="off"
        value={pasted}
        onChangeText={setPasted}
      />
      <Button
        label={gt`Finish sign-in`}
        disabled={busy || !pasted.trim()}
        onPress={() => {
          const redirectUrl = pasted;
          setPasted("");
          void run({ action: "callback", sessionId: session.id, redirectUrl });
        }}
      />
      <Button
        label={gt`Cancel sign-in`}
        tone="text"
        disabled={busy}
        onPress={() => void run({ action: "cancel", sessionId: session.id })}
      />
    </View>
  );
}

export function HubAccountsScreen({
  route,
}: StaticScreenProps<{
  environmentId: EnvironmentId;
  sourceId: UsageLimitSourceId;
  provider?: HubAccountProvider;
  intent?: CodexSignInIntent;
}>) {
  const { environmentId, sourceId, provider, intent } = route.params;
  const refreshFleet = useAtomRefresh(refreshHubs);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a callback may finish outside the app just as the sign-in screen closes
  useEffect(() => (provider === "codex" ? refreshFleet : undefined), [provider, refreshFleet]);
  const gt = useGT();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const routingSupported = supportsHubRouting(config);
  const canManage = useAtomValue(usageSourceAtoms.accountCommand.permissionAtom(environmentId));
  const read = useAtomCommand(usageSourceAtoms.accounts, { reportFailure: false });
  const command = useAtomCommand(usageSourceAtoms.accountCommand, { reportFailure: false });
  const readRouting = useAtomCommand(usageSourceAtoms.hubRoutingGet, { reportFailure: false });
  const runRouting = useAtomCommand(usageSourceAtoms.hubRoutingRun, { reportFailure: false });
  const [current, setSnapshot] = useState<HubAccountsSnapshot | null>(null);
  const selected =
    current && hubAccountsForProvider(current, provider, config?.settings.usageLimitSources);
  const { fleetPanels } = useProviderAccountEnvironments(!!intent);
  const rows =
    intent &&
    Array.from(fleetPanels.values()).find(
      (panel) => panel.view.destination === intent.destination && panel.rows.length,
    )?.rows;
  const signIn = intent && selected ? codexSignInView(intent, selected, rows) : null;
  const snapshot = signIn?.snapshot ?? selected;
  const [routingSnapshot, setRoutingSnapshot] = useState<HubRoutingSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const pollingRef = useRef(false);
  const loadSeqRef = useRef(0);
  const lastSourceCheckedAtRef = useRef<string | undefined>(undefined);
  const formatTime = useMessageTimeFormatter();
  const [blocked, setBlocked] = useState(false);
  const [pollError, setPollError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<UsageAccountSortKey>("priority");
  const [sortDir, setSortDir] = useState<SortDirection>("desc");
  const now = useNowMinuteMs();
  const load = useStableCallback(async () => {
    const seq = ++loadSeqRef.current;
    const [result, routingResult] = await Promise.all([
      read({ environmentId, input: { sourceId } }),
      provider === undefined && routingSupported
        ? readRouting({ environmentId, input: undefined })
        : Promise.resolve(null),
    ]);
    if (seq !== loadSeqRef.current) return;
    setError(usageCommandError(result, m));
    setBlocked(result._tag !== "Success");
    if (result._tag === "Success") {
      setPollError(null);
      setSnapshot(result.value);
      if (!provider) setNotice(result.value.notice ?? null);
    }
    if (routingResult && routingResult._tag === "Success") {
      setRoutingSnapshot(routingResult.value);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the selected hub's live account list when its native route opens
  useEffect(() => {
    void load();
  }, [load]);
  const selectedSource = config?.usageLimitSources?.find((source) => source.id === sourceId);
  const selectedSourceSyncKey = selectedSource
    ? `${selectedSource.checkedAt}:${(selectedSource.hubAccountStates ?? [])
        .map((s) => `${s.id}=${s.priority ?? ""}:${s.keptForFable ? 1 : 0}:${s.disabled ? 1 : 0}`)
        .join(",")}`
    : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes account priorities and badges when background routing updates the hub snapshot
  useEffect(() => {
    if (lastSourceCheckedAtRef.current === undefined) {
      lastSourceCheckedAtRef.current = selectedSourceSyncKey;
      return;
    }
    if (selectedSourceSyncKey === lastSourceCheckedAtRef.current || busy) return;
    lastSourceCheckedAtRef.current = selectedSourceSyncKey;
    void load();
  }, [selectedSourceSyncKey, busy, load]);
  const run = useStableCallback(async (input: HubAccountsCommand) => {
    const polling = input.action === "status";
    if (!polling) {
      setBusy(true);
      setNotice(null);
    }
    const result = await command({ environmentId, input });
    if (!polling) setBusy(false);
    if (input.action === "status") setPollError(usageCommandError(result, m));
    else setError(usageCommandError(result, m));
    if (result._tag === "Success") {
      if (!polling) setPollError(null);
      if (result.value.snapshot.sourceId === sourceId) setSnapshot(result.value.snapshot);
      else await load();
      if (input.action !== "status" || result.value.message)
        setNotice(result.value.message ?? null);
    } else if (!polling) {
      const refreshed = await read({ environmentId, input: { sourceId } });
      if (refreshed._tag === "Success") setSnapshot(refreshed.value);
    }
  });
  const { pending, accounts } = hubAccountSections(snapshot, provider, canManage && !blocked);
  const waiting = hubWaitingProviders(snapshot);
  const addProviders: readonly HubAccountProvider[] = provider ? [provider] : ["claude", "codex"];
  const poll = useStableCallback(async () => {
    if (!snapshot || busy || !canManage || pollingRef.current) return;
    await pollHubSignIns(snapshot, run, pollingRef);
  });
  const pendingKey = pending.map((entry) => `${entry.id}:${!!entry.url}`).join(",");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes server-owned sign-ins while the native route is mounted; the Mac never re-sends a refused key, so polling through errors is safe
  useEffect(() => {
    if (!pendingKey) return;
    void poll();
    const timer = setInterval(() => void poll(), 2000);
    return () => clearInterval(timer);
  }, [pendingKey, poll]);
  const act = (input: HubAccountAction) =>
    snapshot ? run({ ...input, sourceId, hubRevision: snapshot.hubRevision }) : Promise.resolve();
  const accountAction = (
    account: HubAccount,
    action: "remove" | "clearCooldown" | "setDisabled",
    disabled = false,
  ) =>
    act({
      accountId: account.id,
      revision: account.revision,
      ...(action === "setDisabled" ? { action, disabled } : { action }),
    });
  const confirm = (account: HubAccount, removing: boolean) => {
    if (!snapshot) return;
    Dialog.alert(
      removing ? gt`Remove account?` : gt`Turn off account?`,
      hubAccountConfirmation(snapshot, account, removing, now, m),
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: removing ? gt`Remove` : gt`Turn off`,
          style: "destructive",
          onPress: () => void accountAction(account, removing ? "remove" : "setDisabled", true),
        },
      ],
    );
  };
  const hubRoutingStatus = routingSnapshot?.hubs.find((hub) => hub.sourceId === sourceId);
  const routingAccountById = new Map(
    (hubRoutingStatus?.accounts ?? []).map((entry) => [entry.id, entry]),
  );
  const sortedAccounts = sortHubAccounts(accounts, selectedSource?.accounts, sortBy, sortDir, now);
  const sortLabels: Record<UsageAccountSortKey, string> = {
    priority: gt`Priority`,
    recent: gt`Recently added`,
    name: gt`Name`,
    usage: gt`Usage left`,
    reset: gt`Soonest reset`,
    status: gt`Status`,
  };
  const triggerRoutingNow = async () => {
    setBusy(true);
    setError(null);
    const result = await runRouting({ environmentId, input: { sourceId } });
    setBusy(false);
    if (result._tag === "Success") {
      setRoutingSnapshot(result.value);
      await load();
    } else {
      setError(usageCommandError(result, m));
    }
  };
  return (
    <SettingsScreen
      title={provider ? gt`${{ provider: hubProviderLabel(provider) }} accounts` : gt`Hub accounts`}
    >
      <ScreenScrollView
        className="flex-1"
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 p-5 pb-12"
      >
        {snapshot ? (
          <Text className="text-base font-t3-medium text-foreground">
            {provider
              ? gt`${{ provider: hubProviderLabel(provider) }} accounts in ${{ hub: snapshot.label }}`
              : gt`Accounts in ${{ hub: snapshot.label }}`}
          </Text>
        ) : null}
        {intent ? (
          <View className="flex-row flex-wrap items-center gap-2">
            <Text className="text-sm text-foreground">{intent.name}</Text>
            <CodexIdentity email={intent.identity.email} workspace={intent.identity.workspaceId} />
          </View>
        ) : null}
        {error || pollError ? (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {error ?? pollError}
          </Text>
        ) : null}
        {notice ? (
          <Text accessibilityLiveRegion="polite" className="text-sm text-foreground">
            {notice}
          </Text>
        ) : null}
        {!snapshot && !error ? (
          <Text className="text-sm text-foreground-muted">
            <T>Loading accounts…</T>
          </Text>
        ) : null}
        {!canManage ? (
          <Text className="text-sm text-foreground-muted">
            <T>
              Read only. Managing accounts requires permission to manage providers and write
              settings.
            </T>
          </Text>
        ) : null}
        <View className="flex-row flex-wrap items-center justify-between gap-2">
          <View className="flex-row flex-wrap items-center gap-2">
            <Button label={gt`Refresh`} tone="text" disabled={busy} onPress={() => void load()} />
            {canManage && !blocked && accounts.length > 0 && supportsHubCapabilityProbe(config) ? (
              <Button
                label={gt`Check features`}
                tone="text"
                disabled={busy}
                onPress={() =>
                  void act({
                    action: "probeCapabilities",
                    ...(provider ? { provider } : {}),
                  })
                }
              />
            ) : null}
            {provider === undefined &&
            canManage &&
            routingSupported &&
            hubRoutingStatus?.eligible ? (
              <Button
                label={gt`Run routing now`}
                tone="text"
                disabled={busy}
                onPress={() => void triggerRoutingNow()}
              />
            ) : null}
          </View>
          {!intent && accounts.length > 1 ? (
            <View className="flex-row items-center gap-1.5">
              <Menu
                accessibilityLabel={gt`Sort accounts`}
                actions={(["priority", "recent", "name", "usage", "reset", "status"] as const).map(
                  (key) => ({
                    id: key,
                    title: sortLabels[key],
                    state: sortBy === key ? "on" : "off",
                  }),
                )}
                onPressAction={({ nativeEvent }) => {
                  const next = nativeEvent.event as UsageAccountSortKey;
                  setSortBy(next);
                  setSortDir(defaultSortDirection(next));
                }}
              >
                <Button
                  tone="secondary"
                  size="compact"
                  label={gt`Sort: ${{ sort: sortLabels[sortBy] }}`}
                  onPress={() => {}}
                />
              </Menu>
              <Button
                tone="secondary"
                size="compact"
                label={sortDir === "asc" ? "↑" : "↓"}
                accessibilityLabel={sortDir === "asc" ? gt`Sort ascending` : gt`Sort descending`}
                onPress={() => setSortDir((prev) => (prev === "asc" ? "desc" : "asc"))}
              />
            </View>
          ) : null}
        </View>
        {provider === undefined && hubRoutingStatus ? (
          <View className="gap-0.5 rounded-xl bg-grouped-card p-3">
            <Text className="text-xs font-t3-medium text-foreground">
              <T>Routing</T>
            </Text>
            <Text className="text-3xs text-foreground-muted">
              {hubRoutingReasonLabel(hubRoutingStatus.reason, m) ??
                (hubRoutingStatus.lastRunAt
                  ? gt`Last run ${{ time: formatTime(hubRoutingStatus.lastRunAt, now) }}`
                  : gt`Ready`)}
            </Text>
            {hubRoutingStatus.appliedPolicySavedAt ? (
              <Text className="text-3xs text-foreground-muted">
                {gt`Policy revision: ${{ time: formatTime(hubRoutingStatus.appliedPolicySavedAt, now) }}`}
              </Text>
            ) : null}
            {hubRoutingStatus.lastError ? (
              <Text className="text-3xs text-danger-foreground">{hubRoutingStatus.lastError}</Text>
            ) : null}
            {hubRoutingStatus.warnings.map((warning) => (
              <Text key={warning} className="text-3xs text-warning-foreground">
                {warning}
              </Text>
            ))}
          </View>
        ) : null}
        {snapshot ? (
          <>
            {signIn && (signIn.state !== "missing" || notice) ? (
              <Text accessibilityLiveRegion="polite" className="text-sm text-foreground">
                {codexSignInPrompt(signIn.state, m)}
              </Text>
            ) : null}
            {canManage &&
            !blocked &&
            (!provider || !waiting.has(provider)) &&
            (!signIn || signIn.canStart) ? (
              <View className="flex-row flex-wrap gap-2">
                {addProviders.map((provider) => (
                  <Button
                    key={provider}
                    label={
                      intent
                        ? gt`Sign in`
                        : provider === "claude"
                          ? gt`Add Claude account`
                          : gt`Add Codex account`
                    }
                    disabled={busy || waiting.has(provider)}
                    onPress={() =>
                      void act({
                        action: "start",
                        provider,
                        ...(intent
                          ? { fleetRef: codexSignInRef(intent.identity, intent.revision) }
                          : {}),
                      })
                    }
                  />
                ))}
              </View>
            ) : null}
            {pending.map((session) => (
              <PendingSignIn
                key={session.id}
                session={session}
                target={snapshot.accounts.find((account) => account.id === session.targetId)}
                busy={busy}
                run={(input) => act(input)}
              />
            ))}
            {canManage
              ? snapshot.waitingElsewhere.map((session) => (
                  <View key={session.id} className="gap-2">
                    <Text className="text-sm text-foreground">
                      {gt`A ${{ provider: hubProviderLabel(session.provider) }} sign-in is waiting in ${{ hub: session.label }}.`}
                    </Text>
                    <Button
                      label={gt`Cancel sign-in`}
                      disabled={busy}
                      onPress={() =>
                        void run({
                          sourceId: session.sourceId,
                          hubRevision: session.hubRevision,
                          action: "cancel",
                          sessionId: session.id,
                        })
                      }
                    />
                  </View>
                ))
              : null}
            {!intent && provider && !pending.length && !accounts.length ? (
              <Text className="text-sm text-foreground-muted">
                {gt`No ${{ provider: hubProviderLabel(provider) }} accounts on this hub yet.`}
              </Text>
            ) : !provider && !accounts.length ? (
              <Text className="text-sm text-foreground-muted">
                <T>No accounts on this hub yet.</T>
              </Text>
            ) : null}
            {!intent &&
              sortedAccounts.map((account) => {
                const routing = routingAccountById.get(account.id);
                const reading = matchHubSourceAccount(account, selectedSource?.accounts);
                const remaining = hubAccountRemainingPercent(account, reading, now);
                const keptForFable = Boolean(routing?.keptForFable || account.state?.keptForFable);
                const badges = summarizeAccountCapabilities(
                  {
                    capabilities: account.capabilities ?? account.state?.capabilities,
                    routedModels: reading?.models,
                    keptForFable,
                  },
                  m,
                );
                return (
                  <View
                    key={account.id}
                    className={
                      account.disabled
                        ? "gap-1.5 rounded-xl bg-grouped-card p-3 opacity-60"
                        : "gap-1.5 rounded-xl bg-grouped-card p-3"
                    }
                  >
                    <View className="flex-row items-center justify-between gap-2">
                      <Text
                        selectable
                        className="min-w-0 flex-1 text-sm font-t3-medium text-foreground"
                      >
                        {hubAccountName(account)}
                      </Text>
                      <View className="flex-row items-center gap-2">
                        {account.state ? (
                          <Text className="text-xs font-t3-medium tabular-nums text-foreground">
                            {gt`P${{ priority: account.state.priority }}`}
                          </Text>
                        ) : null}
                        {remaining !== null ? (
                          <Text className="text-xs tabular-nums text-foreground-muted">
                            {gt`${{ remaining }}% left`}
                          </Text>
                        ) : null}
                      </View>
                    </View>
                    <Text className="text-xs text-foreground-muted">
                      {hubAccountDetails(account)} · {account.disabled ? <T>Off</T> : <T>On</T>}
                      {account.createdAt
                        ? ` · ${gt`Added ${{ time: formatTime(account.createdAt, now) }}`}`
                        : ""}
                      {!provider && routing
                        ? ` · ${
                            routing.matchedTier
                              ? gt`Tier: ${{ tier: routing.matchedTier }}`
                              : gt`Other accounts`
                          }`
                        : ""}
                    </Text>
                    {badges.length > 0 ? (
                      <View className="flex-row flex-wrap gap-1.5">
                        {badges.map((badge) => (
                          <Text
                            key={badge.id}
                            className={
                              badge.tone === "warning"
                                ? "rounded-full bg-warning-surface px-2 py-0.5 text-3xs font-t3-medium text-warning-foreground"
                                : badge.tone === "accent"
                                  ? "rounded-full bg-accent-surface px-2 py-0.5 text-3xs font-t3-medium text-foreground"
                                  : "rounded-full bg-muted-surface px-2 py-0.5 text-3xs text-foreground-muted"
                            }
                          >
                            {badge.label}
                          </Text>
                        ))}
                      </View>
                    ) : null}
                    {hubCooldownCurrent(account, now) ? (
                      <Text className="text-xs text-foreground-muted">{gt`Cooling down until ${{ time: formatTime(account.cooldownUntil!) }}`}</Text>
                    ) : null}
                    {account.error ? (
                      <Text className="text-xs text-danger-foreground">{account.error}</Text>
                    ) : null}
                    {!account.configurable ? (
                      <Text className="text-xs text-foreground-muted">
                        {account.readOnly === "config" ? (
                          <T>Set in hub config</T>
                        ) : (
                          <T>Not managed from mTalk</T>
                        )}
                      </Text>
                    ) : canManage && !blocked ? (
                      <View className="flex-row flex-wrap items-center gap-2">
                        {snapshot.targetedRecovery &&
                        (account.provider === "claude" || account.provider === "codex") ? (
                          <Button
                            size="compact"
                            label={gt`Sign in again`}
                            accessibilityLabel={gt`Sign in again for ${{ name: hubAccountName(account) }}`}
                            disabled={busy || waiting.has(account.provider)}
                            onPress={() =>
                              void act({
                                action: "start",
                                provider: account.provider === "claude" ? "claude" : "codex",
                                target: account,
                              })
                            }
                          />
                        ) : null}
                        <Button
                          size="compact"
                          label={account.disabled ? gt`Turn on` : gt`Turn off`}
                          accessibilityLabel={
                            account.disabled
                              ? gt`Turn on ${{ name: hubAccountName(account) }}`
                              : gt`Turn off ${{ name: hubAccountName(account) }}`
                          }
                          disabled={busy}
                          onPress={() =>
                            account.disabled
                              ? void accountAction(account, "setDisabled", false)
                              : confirm(account, false)
                          }
                        />
                        {hubCooldownCurrent(account, now) ? (
                          <Button
                            size="compact"
                            label={hubCooldownLabel(account, formatTime, now, m)}
                            accessibilityLabel={gt`Clear cooldown for ${{ name: hubAccountName(account) }}`}
                            accessibilityHint={hubCooldownLabel(account, formatTime, now, m)}
                            disabled={busy}
                            onPress={() => void accountAction(account, "clearCooldown")}
                          />
                        ) : null}
                        <Button
                          size="compact"
                          label={gt`Remove`}
                          accessibilityLabel={gt`Remove ${{ name: hubAccountName(account) }}`}
                          tone="text"
                          disabled={busy}
                          onPress={() => confirm(account, true)}
                        />
                      </View>
                    ) : null}
                  </View>
                );
              })}
          </>
        ) : null}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
