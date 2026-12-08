import { useNowMinute } from "../../hooks/useNowMinute";
import { XIcon } from "lucide-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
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
  hubAccountName,
  hubCooldownLabel,
} from "@t3tools/client-runtime/mtalk/usage/hubAccounts";
import { usageCommandError } from "@t3tools/client-runtime/mtalk/usage/detection";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";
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

export function HubAccountsButton({
  environmentId,
  sourceId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly sourceId: UsageLimitSourceId;
  readonly label?: string;
}) {
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const [open, setOpen] = useState(false);
  if (!config?.mtalkHubAccounts) return null;
  return (
    <>
      <Button size="xs" variant="outline" onClick={() => setOpen(true)}>
        {label ?? <T>Accounts</T>}
      </Button>
      {open ? (
        <Dialog open onOpenChange={setOpen}>
          <DialogPopup className="max-w-2xl">
            <HubAccounts environmentId={environmentId} sourceId={sourceId} />
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}

function PendingSignIn({
  session,
  busy,
  run,
}: {
  readonly session: HubSignIn;
  readonly busy: boolean;
  readonly run: (
    command:
      | { action: "callback"; sessionId: string; redirectUrl: string }
      | { action: "cancel"; sessionId: string },
  ) => Promise<void>;
}) {
  const gt = useGT();
  const [pasted, setPasted] = useState("");
  const [copyError, setCopyError] = useState(false);
  return (
    <section className="space-y-3 rounded-xl border p-4">
      <div className="flex justify-end">
        <Button
          size="xs"
          variant="ghost"
          aria-label={gt`Close`}
          disabled={busy}
          onClick={() => void run({ action: "cancel", sessionId: session.id })}
        >
          <XIcon aria-hidden className="size-4" />
        </Button>
      </div>
      <p className="text-sm">
        {session.targetId ? (
          <T>Sign in with the account you selected on this hub.</T>
        ) : (
          <T>
            Sign in as the new account. If your browser is signed in to one already on this hub, use
            a private window.
          </T>
        )}
      </p>
      <p className="text-xs text-muted-foreground">{gt`Waiting for ${{ provider: session.provider === "claude" ? "Claude" : "Codex" }} sign-in. Expires at ${{ time: new Date(session.expiresAt).toLocaleTimeString() }}.`}</p>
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
                void navigator.clipboard.writeText(session.url!).catch(() => setCopyError(true))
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

function HubAccounts({
  environmentId,
  sourceId,
}: {
  readonly environmentId: EnvironmentId;
  readonly sourceId: UsageLimitSourceId;
}) {
  const gt = useGT();
  const m = useMessages();
  const canManage = useAtomValue(usageSourceAtoms.accountCommand.permissionAtom(environmentId));
  const read = useAtomCommand(usageSourceAtoms.accounts, { reportFailure: false });
  const command = useAtomCommand(usageSourceAtoms.accountCommand, { reportFailure: false });
  const [snapshot, setSnapshot] = useState<HubAccountsSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ account: HubAccount; removing: boolean } | null>(null);
  const clockMinute = useNowMinute();
  const now = Date.parse(`${clockMinute}:00Z`);
  const load = useStableCallback(async () => {
    const result = await read({ environmentId, input: { sourceId } });
    setError(usageCommandError(result, m));
    setBlocked(result._tag !== "Success");
    if (result._tag === "Success") {
      setSnapshot(result.value);
      setNotice(result.value.notice ?? null);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the selected hub's live account list when the dialog opens
  useEffect(() => {
    void load();
  }, [load]);
  const run = useStableCallback(async (input: HubAccountsCommand) => {
    setBusy(true);
    const result = await command({ environmentId, input });
    setBusy(false);
    if (input.action !== "status" || result._tag !== "Success" || result.value.message)
      setError(usageCommandError(result, m));
    if (result._tag === "Success") {
      setBlocked(false);
      if (result.value.snapshot.sourceId === sourceId) setSnapshot(result.value.snapshot);
      else await load();
      setNotice(result.value.message ?? result.value.snapshot.notice ?? null);
    } else {
      const failure = squashAtomCommandFailure(result);
      setBlocked(
        !(
          failure &&
          typeof failure === "object" &&
          "reason" in failure &&
          (failure.reason === "callback" || failure.reason === "busy")
        ),
      );
    }
    if (
      result._tag !== "Success" &&
      usageCommandError(result, m)?.includes("That account changed")
    ) {
      const refreshed = await read({ environmentId, input: { sourceId } });
      if (refreshed._tag === "Success") {
        setSnapshot(refreshed.value);
        setBlocked(false);
      }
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes server-owned sign-ins while this screen is visible; failures stop automatic calls to avoid refused-key retries
  useEffect(() => {
    if (!pendingKey || !canManage || blocked) return;
    const timer = setInterval(() => void poll(), 2000);
    return () => clearInterval(timer);
  }, [pendingKey, canManage, blocked, poll]);
  const act = (input: Omit<HubAccountsCommand, "sourceId" | "hubRevision">) => {
    if (!snapshot) return Promise.resolve();
    return run({ ...input, sourceId, hubRevision: snapshot.hubRevision } as HubAccountsCommand);
  };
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
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {snapshot ? gt`Accounts in ${{ hub: snapshot.label }}` : gt`Hub accounts`}
        </DialogTitle>
        <DialogDescription>
          <T>Manage the accounts this Mac's hub uses for requests.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="space-y-4">
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          {notice ? (
            <p role="status" className="text-sm">
              {notice}
            </p>
          ) : null}
          {!snapshot && !error ? (
            <p>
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
          <Button size="xs" variant="ghost" disabled={busy} onClick={() => void load()}>
            <T>Refresh</T>
          </Button>
          {snapshot ? (
            <>
              {canManage && !blocked ? (
                <div className="flex flex-wrap gap-2">
                  {(["claude", "codex"] as const).map((provider) => (
                    <Button
                      key={provider}
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        void act({ action: "start", provider } as Omit<
                          HubAccountsCommand,
                          "sourceId" | "hubRevision"
                        >)
                      }
                    >
                      {provider === "claude" ? <T>Add Claude account</T> : <T>Add Codex account</T>}
                    </Button>
                  ))}
                </div>
              ) : null}
              {canManage && !blocked
                ? snapshot.pending.map((session) => (
                    <PendingSignIn
                      key={session.id}
                      session={session}
                      busy={busy}
                      run={(input) =>
                        act(input as Omit<HubAccountsCommand, "sourceId" | "hubRevision">)
                      }
                    />
                  ))
                : null}
              {canManage
                ? snapshot.waitingElsewhere.map((session) => (
                    <div key={session.id} className="flex items-center gap-2">
                      <span className="text-sm">
                        {session.provider} · {session.sourceId}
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
              {!snapshot.accounts.length ? (
                <p className="text-sm text-muted-foreground">
                  <T>No accounts on this hub yet.</T>
                </p>
              ) : null}
              {snapshot.accounts.map((account) => (
                <article key={account.id} className="space-y-2 rounded-xl border p-4">
                  <p className="break-words text-sm font-medium">{hubAccountName(account)}</p>
                  <p className="text-xs text-muted-foreground">
                    {account.provider} · {account.plan} ·{" "}
                    {account.disabled ? <T>Off</T> : <T>On</T>}
                  </p>
                  {account.state?.cooldownUntil ? (
                    <p className="text-xs">{gt`Cooling down until ${{ time: new Date(account.state.cooldownUntil).toLocaleString() }}`}</p>
                  ) : null}
                  {account.error ? (
                    <p className="text-xs text-destructive">{account.error}</p>
                  ) : null}
                  {!account.configurable ? (
                    <p className="text-xs text-muted-foreground">
                      <T>Set in hub config</T>
                    </p>
                  ) : canManage && !blocked ? (
                    <div className="flex flex-wrap gap-2">
                      {snapshot.targetedRecovery &&
                      (account.provider === "claude" || account.provider === "codex") ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            void act({
                              action: "start",
                              provider: account.provider,
                              target: account,
                            } as Omit<HubAccountsCommand, "sourceId" | "hubRevision">)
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
                      {account.state?.cooldownUntil ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void accountAction(account, "clearCooldown")}
                        >
                          {hubCooldownLabel(account, m)}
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
            <AlertDialogDescription>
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
              <T>Confirm</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
