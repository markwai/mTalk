import { useNowMinuteMs } from "../../lib/clock";
import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type {
  EnvironmentId,
  HubAccount,
  HubAccountsCommand,
  HubAccountsSnapshot,
  HubSignIn,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import {
  hubAccountConfirmation,
  hubAccountDetails,
  hubAccountName,
  hubCooldownLabel,
  hubProviderLabel,
} from "@t3tools/client-runtime/mtalk/usage/hubAccounts";
import { usageCommandError } from "@t3tools/client-runtime/mtalk/usage/detection";
import { T, useGT, useMessages } from "gt-react-native";
import * as Clipboard from "expo-clipboard";
import { useEffect, useState } from "react";
import { TextInput, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SettingsScreen } from "../../features/settings/components/SettingsScreen";
import { useStableCallback } from "../../lib/useStableCallback";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { usageSourceAtoms } from "./state";

export function HubAccountsButton({
  environmentId,
  sourceId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly sourceId: UsageLimitSourceId;
  readonly label?: string;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  if (!config?.mtalkHubAccounts) return null;
  return (
    <Button
      label={label ?? gt`Accounts`}
      tone="text"
      onPress={() =>
        navigation.dispatch(StackActions.push("SettingsHubAccounts", { environmentId, sourceId }))
      }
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
  const [linkError, setLinkError] = useState(false);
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
      <Text className="text-xs text-foreground-muted">{gt`Waiting for ${{ provider: session.provider === "claude" ? "Claude" : "Codex" }} sign-in. Expires at ${{ time: new Date(session.expiresAt).toLocaleTimeString() }}.`}</Text>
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
              label={gt`Copy`}
              onPress={() =>
                void Clipboard.setStringAsync(session.url!).catch(() => setLinkError(true))
              }
            />
          </View>
        </>
      ) : null}
      {linkError ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          <T>Could not open or copy the link. Select and copy it into your browser.</T>
        </Text>
      ) : null}
      <TextInput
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
}: StaticScreenProps<{ environmentId: EnvironmentId; sourceId: UsageLimitSourceId }>) {
  const { environmentId, sourceId } = route.params;
  const gt = useGT();
  const m = useMessages();
  const canManage = useAtomValue(usageSourceAtoms.accountCommand.permissionAtom(environmentId));
  const read = useAtomCommand(usageSourceAtoms.accounts, { reportFailure: false });
  const command = useAtomCommand(usageSourceAtoms.accountCommand, { reportFailure: false });
  const [snapshot, setSnapshot] = useState<HubAccountsSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [pollError, setPollError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const now = useNowMinuteMs();
  const load = useStableCallback(async () => {
    const result = await read({ environmentId, input: { sourceId } });
    setError(usageCommandError(result, m));
    setBlocked(result._tag !== "Success");
    if (result._tag === "Success") {
      setSnapshot(result.value);
      setNotice(result.value.notice ?? null);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the selected hub's live account list when its native route opens
  useEffect(() => {
    void load();
  }, [load]);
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
      if (result.value.snapshot.sourceId === sourceId) setSnapshot(result.value.snapshot);
      else await load();
      if (input.action !== "status" || result.value.message)
        setNotice(result.value.message ?? null);
    } else if (usageCommandError(result, m)?.includes("That account changed")) {
      const refreshed = await read({ environmentId, input: { sourceId } });
      if (refreshed._tag === "Success") setSnapshot(refreshed.value);
    }
  });
  const poll = useStableCallback(async () => {
    if (!snapshot || busy || !canManage) return;
    for (const session of snapshot.pending)
      await run({
        sourceId,
        hubRevision: snapshot.hubRevision,
        action: "status",
        sessionId: session.id,
      });
  });
  const pendingKey = snapshot?.pending.map((entry) => entry.id).join(",") ?? "";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes server-owned sign-ins while the native route is mounted; the Mac never re-sends a refused key, so polling through errors is safe
  useEffect(() => {
    if (!pendingKey || !canManage || blocked) return;
    const timer = setInterval(() => void poll(), 2000);
    return () => clearInterval(timer);
  }, [pendingKey, canManage, blocked, poll]);
  const waiting = new Set(
    [...(snapshot?.pending ?? []), ...(snapshot?.waitingElsewhere ?? [])].map(
      (session) => session.provider,
    ),
  );
  const act = (input: Omit<HubAccountsCommand, "sourceId" | "hubRevision">) =>
    snapshot
      ? run({ ...input, sourceId, hubRevision: snapshot.hubRevision } as HubAccountsCommand)
      : Promise.resolve();
  const accountAction = (
    account: HubAccount,
    action: "remove" | "clearCooldown" | "setDisabled",
    disabled = false,
  ) =>
    act({
      action,
      accountId: account.id,
      revision: account.revision,
      ...(action === "setDisabled" ? { disabled } : {}),
    } as Omit<HubAccountsCommand, "sourceId" | "hubRevision">);
  const confirm = (account: HubAccount, removing: boolean) => {
    if (!snapshot) return;
    Dialog.alert(
      removing ? gt`Remove account?` : gt`Turn off account?`,
      hubAccountConfirmation(snapshot, account, removing, now, m),
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Confirm`,
          style: "destructive",
          onPress: () => void accountAction(account, removing ? "remove" : "setDisabled", true),
        },
      ],
    );
  };
  return (
    <SettingsScreen title={gt`Hub accounts`}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 p-5 pb-12"
      >
        {snapshot ? (
          <Text className="text-base font-t3-medium text-foreground">{gt`Accounts in ${{ hub: snapshot.label }}`}</Text>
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
        <Button label={gt`Refresh`} tone="text" disabled={busy} onPress={() => void load()} />
        {snapshot ? (
          <>
            {canManage && !blocked ? (
              <View className="flex-row flex-wrap gap-2">
                {(["claude", "codex"] as const).map((provider) => (
                  <Button
                    key={provider}
                    label={provider === "claude" ? gt`Add Claude account` : gt`Add Codex account`}
                    disabled={busy || waiting.has(provider)}
                    onPress={() =>
                      void act({ action: "start", provider } as Omit<
                        HubAccountsCommand,
                        "sourceId" | "hubRevision"
                      >)
                    }
                  />
                ))}
              </View>
            ) : null}
            {canManage && !blocked
              ? snapshot.pending.map((session) => (
                  <PendingSignIn
                    key={session.id}
                    session={session}
                    target={snapshot.accounts.find((account) => account.id === session.targetId)}
                    busy={busy}
                    run={(input) =>
                      act(input as Omit<HubAccountsCommand, "sourceId" | "hubRevision">)
                    }
                  />
                ))
              : null}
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
            {!snapshot.accounts.length ? (
              <Text className="text-sm text-foreground-muted">
                <T>No accounts on this hub yet.</T>
              </Text>
            ) : null}
            {snapshot.accounts.map((account) => (
              <View key={account.id} className="gap-2 rounded-xl bg-grouped-card p-4">
                <Text selectable className="text-sm font-t3-medium text-foreground">
                  {hubAccountName(account)}
                </Text>
                <Text className="text-xs text-foreground-muted">
                  {hubAccountDetails(account)} · {account.disabled ? <T>Off</T> : <T>On</T>}
                </Text>
                {account.state?.cooldownUntil ? (
                  <Text className="text-xs text-foreground-muted">{gt`Cooling down until ${{ time: new Date(account.state.cooldownUntil).toLocaleString() }}`}</Text>
                ) : null}
                {account.error ? (
                  <Text className="text-xs text-danger-foreground">{account.error}</Text>
                ) : null}
                {!account.configurable ? (
                  <Text className="text-xs text-foreground-muted">
                    <T>Set in hub config</T>
                  </Text>
                ) : canManage && !blocked ? (
                  <View className="flex-row flex-wrap items-center gap-2">
                    {snapshot.targetedRecovery &&
                    (account.provider === "claude" || account.provider === "codex") ? (
                      <Button
                        label={gt`Sign in again`}
                        disabled={busy}
                        onPress={() =>
                          void act({
                            action: "start",
                            provider: account.provider,
                            target: account,
                          } as Omit<HubAccountsCommand, "sourceId" | "hubRevision">)
                        }
                      />
                    ) : null}
                    <Button
                      label={account.disabled ? gt`Turn on` : gt`Turn off`}
                      disabled={busy}
                      onPress={() =>
                        account.disabled
                          ? void accountAction(account, "setDisabled", false)
                          : confirm(account, false)
                      }
                    />
                    {account.state?.cooldownUntil ? (
                      <Button
                        label={hubCooldownLabel(
                          account,
                          (iso) => new Date(iso).toLocaleString(),
                          m,
                        )}
                        disabled={busy}
                        onPress={() => void accountAction(account, "clearCooldown")}
                      />
                    ) : null}
                    <Button
                      label={gt`Remove`}
                      tone="text"
                      disabled={busy}
                      onPress={() => confirm(account, true)}
                    />
                  </View>
                ) : null}
              </View>
            ))}
          </>
        ) : null}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
