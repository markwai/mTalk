import { codexSignInRef } from "@t3tools/shared/mtalk/usage/sources";
import {
  codexSignInPrompt,
  codexSignInView,
  type CodexFleetPanel,
  type CodexSignInIntent,
} from "@t3tools/client-runtime/mtalk/usage/codexFleet";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { usePrimarySettings } from "../../hooks/useSettings";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useAtomValue } from "@effect/atom-react";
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
  supportsHubRouting,
} from "@t3tools/client-runtime/mtalk/usage/hubRouting";
import {
  hubAccountsForProvider,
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
import { usageCommandError } from "@t3tools/client-runtime/mtalk/usage/detection";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { RedactedSensitiveText } from "../../components/settings/RedactedSensitiveText";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import {
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogPopup,
} from "../../components/ui/dialog";
import {
  AlertDialog,
  AlertDialogPopup,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogClose,
} from "../../components/ui/alert-dialog";
import { useStableCallback } from "../../hooks/useStableCallback";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { usageSourceAtoms } from "./state";

function useHubTimeFormatter() {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const minute = useNowMinute();
  const m = useMessages();
  return (iso: string) =>
    formatUpcomingTimestamp(iso, timestampFormat, Date.parse(`${minute}:00Z`), undefined, m);
}

export function HubAccountsButton({
  environmentId,
  sourceId,
  label,
  showButton = true,
  provider,
}: {
  readonly environmentId: EnvironmentId;
  readonly sourceId: UsageLimitSourceId;
  readonly label?: string;
  readonly showButton?: boolean;
  readonly provider?: HubAccountProvider;
}) {
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.mtalkHubAccounts,
  );
  const [open, setOpen] = useState(false);
  if (!supported) return null;
  return (
    <>
      {showButton ? (
        <Button size="xs" variant="outline" onClick={() => setOpen(true)}>
          {label ?? <T>Accounts</T>}
        </Button>
      ) : null}
      {open ? (
        <Dialog open onOpenChange={setOpen}>
          <DialogPopup className="max-w-2xl">
            <HubAccounts
              environmentId={environmentId}
              sourceId={sourceId}
              {...(provider ? { provider } : {})}
            />
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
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
  const formatTime = useHubTimeFormatter();
  const [copyError, setCopyError] = useState(false);
  return (
    <section className="space-y-3 rounded-xl border p-4">
      <p className="text-sm">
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
      </p>
      <p className="text-xs text-muted-foreground">{gt`Waiting for ${{ provider: hubProviderLabel(session.provider) }} sign-in. Expires at ${{ time: formatTime(session.expiresAt) }}.`}</p>
      {session.url ? (
        <>
          <Input aria-label={gt`Sign-in link`} readOnly value={session.url} />
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="outline"
              render={<a href={session.url} target="_blank" rel="noreferrer" />}
            >
              <T>Open</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void writeTextToClipboard(session.url!).catch(() => setCopyError(true))
              }
            >
              <T>Copy</T>
            </Button>
          </div>
        </>
      ) : null}
      {copyError ? (
        <p role="alert" className="text-xs text-destructive">
          <T>Could not copy. Select and copy the sign-in link.</T>
        </p>
      ) : null}
      <Input
        aria-label={gt`Paste the address the browser ended on`}
        placeholder={gt`Paste the address the browser ended on`}
        autoComplete="off"
        spellCheck={false}
        value={pasted}
        onChange={(event) => setPasted(event.target.value)}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={busy || !pasted.trim()}
          onClick={() => {
            const redirectUrl = pasted;
            setPasted("");
            void run({ action: "callback", sessionId: session.id, redirectUrl });
          }}
        >
          <T>Finish sign-in</T>
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void run({ action: "cancel", sessionId: session.id })}
        >
          <T>Cancel sign-in</T>
        </Button>
      </div>
    </section>
  );
}

export function HubAccounts({
  intent,
  rows,
  environmentId,
  sourceId,
  provider,
}: {
  readonly intent?: CodexSignInIntent;
  readonly rows?: CodexFleetPanel["rows"] | undefined;
  readonly environmentId: EnvironmentId;
  readonly sourceId: UsageLimitSourceId;
  readonly provider?: HubAccountProvider;
}) {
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
  const signIn = intent && selected ? codexSignInView(intent, selected, rows) : null;
  const snapshot = signIn?.snapshot ?? selected;
  const [routingSnapshot, setRoutingSnapshot] = useState<HubRoutingSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const pollingRef = useRef(false);
  const loadSeqRef = useRef(0);
  const lastSourceCheckedAtRef = useRef<string | undefined>(undefined);
  const formatTime = useHubTimeFormatter();
  const [blocked, setBlocked] = useState(false);
  const [pollError, setPollError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ account: HubAccount; removing: boolean } | null>(null);
  const clockMinute = useNowMinute();
  const now = Date.parse(`${clockMinute}:00Z`);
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the selected hub's live account list when the dialog opens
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
  const waiting = hubWaitingProviders(snapshot);
  const addProviders: readonly HubAccountProvider[] = provider ? [provider] : ["claude", "codex"];
  const poll = useStableCallback(async () => {
    if (!snapshot || busy || !canManage || pollingRef.current) return;
    await pollHubSignIns(snapshot, run, pollingRef);
  });
  const pendingKey = snapshot?.pending.map((entry) => `${entry.id}:${!!entry.url}`).join(",") ?? "";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes server-owned sign-ins while this screen is visible; the Mac never re-sends a refused key, so polling through errors is safe
  useEffect(() => {
    if (!pendingKey || !canManage || blocked) return;
    void poll();
    const timer = setInterval(() => void poll(), 2000);
    return () => clearInterval(timer);
  }, [pendingKey, canManage, blocked, poll]);
  const act = (input: HubAccountAction) => {
    if (!snapshot) return Promise.resolve();
    return run({ ...input, sourceId, hubRevision: snapshot.hubRevision });
  };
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
  const hubRoutingStatus = routingSnapshot?.hubs.find((hub) => hub.sourceId === sourceId);
  const routingAccountById = new Map(
    (hubRoutingStatus?.accounts ?? []).map((entry) => [entry.id, entry]),
  );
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
    <>
      <DialogHeader>
        <DialogTitle>
          {snapshot
            ? provider
              ? gt`${{ provider: hubProviderLabel(provider) }} accounts in ${{ hub: snapshot.label }}`
              : gt`Accounts in ${{ hub: snapshot.label }}`
            : gt`Hub accounts`}
        </DialogTitle>
        <DialogDescription>
          {intent ? (
            <span className="flex flex-wrap items-center gap-2">
              {intent.name}
              <RedactedSensitiveText
                value={intent.identity.email}
                ariaLabel={gt`Toggle account email visibility`}
                revealTooltip={gt`Click to reveal email`}
                hideTooltip={gt`Click to hide email`}
              />
              {intent.identity.workspaceId}
            </span>
          ) : (
            <T>Manage the accounts this hub uses for requests.</T>
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="space-y-4">
          {error || pollError ? (
            <p role="alert" className="text-sm text-destructive">
              {error ?? pollError}
            </p>
          ) : null}
          {notice ? (
            <p role="status" className="text-sm">
              {notice}
            </p>
          ) : null}
          {!snapshot && !error ? (
            <p className="text-sm text-muted-foreground">
              <T>Loading accounts…</T>
            </p>
          ) : null}
          {!canManage ? (
            <p className="text-sm text-muted-foreground">
              <T>
                Read only. Managing accounts requires permission to manage providers and write
                settings.
              </T>
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => void load()}>
              <T>Refresh</T>
            </Button>
            {provider === undefined &&
            canManage &&
            routingSupported &&
            hubRoutingStatus?.eligible ? (
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => void triggerRoutingNow()}
              >
                <T>Run routing now</T>
              </Button>
            ) : null}
          </div>
          {provider === undefined && hubRoutingStatus ? (
            <div className="rounded-lg border px-3 py-2 text-xs space-y-0.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">
                  <T>Routing</T>
                </span>
                <span className="text-muted-foreground">
                  {hubRoutingReasonLabel(hubRoutingStatus.reason, m) ??
                    (hubRoutingStatus.lastRunAt
                      ? gt`Last run ${{ time: formatTime(hubRoutingStatus.lastRunAt) }}`
                      : gt`Ready`)}
                </span>
              </div>
              {hubRoutingStatus.appliedPolicySavedAt ? (
                <p className="text-3xs text-muted-foreground">
                  {gt`Policy revision: ${{ time: formatTime(hubRoutingStatus.appliedPolicySavedAt) }}`}
                </p>
              ) : null}
              {hubRoutingStatus.lastError ? (
                <p className="text-3xs text-destructive">{hubRoutingStatus.lastError}</p>
              ) : null}
              {hubRoutingStatus.warnings.map((warning) => (
                <p key={warning} className="text-3xs text-warning">
                  {warning}
                </p>
              ))}
            </div>
          ) : null}
          {snapshot ? (
            <>
              {signIn && (signIn.state !== "missing" || notice) ? (
                <p role="status" className="text-sm">
                  {codexSignInPrompt(signIn.state, m)}
                </p>
              ) : null}
              {canManage &&
              !blocked &&
              (!provider || !waiting.has(provider)) &&
              (!signIn || signIn.canStart) ? (
                <div className="flex flex-wrap gap-2">
                  {addProviders.map((provider) => (
                    <Button
                      key={provider}
                      size="sm"
                      disabled={busy || waiting.has(provider)}
                      onClick={() =>
                        void act({
                          action: "start",
                          provider,
                          ...(intent
                            ? { fleetRef: codexSignInRef(intent.identity, intent.revision) }
                            : {}),
                        })
                      }
                    >
                      {intent ? (
                        <T>Sign in</T>
                      ) : provider === "claude" ? (
                        <T>Add Claude account</T>
                      ) : (
                        <T>Add Codex account</T>
                      )}
                    </Button>
                  ))}
                </div>
              ) : null}
              {canManage && !blocked
                ? snapshot.pending.map((session) => (
                    <PendingSignIn
                      key={session.id}
                      session={session}
                      target={snapshot.accounts.find((account) => account.id === session.targetId)}
                      busy={busy}
                      run={(input) => act(input)}
                    />
                  ))
                : null}
              {canManage
                ? snapshot.waitingElsewhere.map((session) => (
                    <div key={session.id} className="flex items-center gap-2">
                      <span className="text-sm">
                        {gt`A ${{ provider: hubProviderLabel(session.provider) }} sign-in is waiting in ${{ hub: session.label }}.`}
                      </span>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() =>
                          void run({
                            sourceId: session.sourceId,
                            hubRevision: session.hubRevision,
                            action: "cancel",
                            sessionId: session.id,
                          })
                        }
                      >
                        <T>Cancel sign-in</T>
                      </Button>
                    </div>
                  ))
                : null}
              {!intent && !snapshot.pending.length && !snapshot.accounts.length ? (
                <p className="text-sm text-muted-foreground">
                  {provider ? (
                    gt`No ${{ provider: hubProviderLabel(provider) }} accounts on this hub yet.`
                  ) : (
                    <T>No accounts on this hub yet.</T>
                  )}
                </p>
              ) : null}
              {!intent &&
                !(provider && snapshot.pending.length) &&
                snapshot.accounts.map((account) => (
                  <article
                    aria-label={hubAccountName(account)}
                    key={account.id}
                    className="space-y-2 rounded-xl border p-4"
                  >
                    <p className="break-words text-sm font-medium">{hubAccountName(account)}</p>
                    <p className="text-xs text-muted-foreground">
                      {hubAccountDetails(account)} · {account.disabled ? <T>Off</T> : <T>On</T>}
                      {!provider && account.state
                        ? ` · ${gt`Priority ${{ priority: account.state.priority }}`}`
                        : ""}
                      {!provider && routingAccountById.get(account.id)
                        ? ` · ${
                            routingAccountById.get(account.id)!.matchedTier
                              ? gt`Tier: ${{ tier: routingAccountById.get(account.id)!.matchedTier! }}`
                              : gt`Other accounts`
                          }`
                        : ""}
                    </p>
                    {!provider &&
                    (routingAccountById.get(account.id)?.keptForFable ||
                      account.state?.keptForFable) ? (
                      <p className="text-xs text-warning">
                        <T>Kept for Fable (non-Fable models route elsewhere)</T>
                      </p>
                    ) : null}
                    {hubCooldownCurrent(account, now) ? (
                      <p className="text-xs">{gt`Cooling down until ${{ time: formatTime(account.cooldownUntil!) }}`}</p>
                    ) : null}
                    {account.error ? (
                      <p className="text-xs text-destructive">{account.error}</p>
                    ) : null}
                    {!account.configurable ? (
                      <p className="text-xs text-muted-foreground">
                        {account.readOnly === "config" ? (
                          <T>Set in hub config</T>
                        ) : (
                          <T>Not managed from mTalk</T>
                        )}
                      </p>
                    ) : canManage && !blocked ? (
                      <div className="flex flex-wrap gap-2">
                        {snapshot.targetedRecovery &&
                        (account.provider === "claude" || account.provider === "codex") ? (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy || waiting.has(account.provider)}
                            onClick={() =>
                              void act({
                                action: "start",
                                provider: account.provider === "claude" ? "claude" : "codex",
                                target: account,
                              })
                            }
                          >
                            <T>Sign in again</T>
                          </Button>
                        ) : null}
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            account.disabled
                              ? void accountAction(account, "setDisabled", false)
                              : setConfirm({ account, removing: false })
                          }
                        >
                          {account.disabled ? <T>Turn on</T> : <T>Turn off</T>}
                        </Button>
                        {hubCooldownCurrent(account, now) ? (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onClick={() => void accountAction(account, "clearCooldown")}
                          >
                            {hubCooldownLabel(account, formatTime, now, m)}
                          </Button>
                        ) : null}
                        <Button
                          size="xs"
                          variant="destructive"
                          disabled={busy}
                          onClick={() => setConfirm({ account, removing: true })}
                        >
                          <T>Remove</T>
                        </Button>
                      </div>
                    ) : null}
                  </article>
                ))}
            </>
          ) : null}
        </div>
      </DialogPanel>
      <AlertDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm?.removing ? <T>Remove account?</T> : <T>Turn off account?</T>}
            </AlertDialogTitle>
            <AlertDialogDescription className="whitespace-pre-line">
              {snapshot && confirm
                ? hubAccountConfirmation(snapshot, confirm.account, confirm.removing, now, m)
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                if (confirm)
                  void accountAction(
                    confirm.account,
                    confirm.removing ? "remove" : "setDisabled",
                    true,
                  );
                setConfirm(null);
              }}
            >
              {confirm?.removing ? <T>Remove</T> : <T>Turn off</T>}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
