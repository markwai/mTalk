import { usageCommandError } from "@t3tools/client-runtime/mtalk/usage/detection";
import { EllipsisIcon, PlusIcon } from "lucide-react";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../../components/ui/menu";
import { usageHubOriginsMatch } from "@t3tools/shared/mtalk/usage/sources";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { codexAccountKey, type EnvironmentId } from "@t3tools/contracts";
import {
  codexStatusLabel,
  codexFleetRows,
  editTargets,
  enrollment,
  targetChoices,
  type CodexEdit,
  type CodexSignInIntent,
} from "@t3tools/client-runtime/mtalk/usage/codexFleet";
import { useGT, useMessages, T } from "gt-react";
import { useState } from "react";
import { AddUsageLimitSourceDialog } from "../../components/settings/AddUsageLimitSourceDialog";
import { SettingsSection } from "../../components/settings/settingsLayout";
import { RedactedSensitiveText } from "../../components/settings/RedactedSensitiveText";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogPanel,
  DialogFooter,
  DialogDescription,
} from "../../components/ui/dialog";
import { useAtomCommand } from "../../state/use-atom-command";
import { serverEnvironment } from "../../state/server";
import { codexFleetAtom, usageSourceAtoms } from "./state";
import { HubAccounts } from "./HubAccounts";

export function CodexFleetAccounts({
  environmentId,
  environmentLabel,
  endpoint,
}: {
  environmentId: EnvironmentId;
  environmentLabel: string;
  endpoint: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const view = useAtomValue(codexFleetAtom(environmentId));
  const refresh = useAtomRefresh(codexFleetAtom(environmentId));
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const manage = useAtomValue(usageSourceAtoms.accountCommand.permissionAtom(environmentId));
  const command = useAtomCommand(usageSourceAtoms.accountCommand, { reportFailure: false });
  const [startError, setStartError] = useState<string | null>(null);
  const save = useAtomCommand(usageSourceAtoms.codexFleetSave, { reportFailure: false });
  const [edit, setEdit] = useState<CodexEdit | null>(null);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [login, setLogin] = useState<React.ComponentProps<typeof HubAccounts> | null>(null);
  const begin = (draft: CodexEdit) => {
    setFailed(false);
    setEdit(draft);
  };
  const commit = async () => {
    if (!edit || busy) return;
    setBusy(true);
    const result = await save({
      environmentId,
      input: { ...edit.change, targets: edit.targets, destination: edit.destination },
    });
    setBusy(false);
    setFailed(result._tag !== "Success");
    if (result._tag === "Success") {
      setEdit(null);
      refresh();
    }
  };
  const identity = (value: string) => (
    <RedactedSensitiveText
      value={value}
      ariaLabel={gt`Toggle account email visibility`}
      revealTooltip={gt`Click to reveal email`}
      hideTooltip={gt`Click to hide email`}
      className="max-w-full truncate"
    />
  );
  const { destination, origin } = view;
  const pending = origin.find((hub) =>
    hub.snapshot?.pending.some((session) => session.provider === "codex"),
  );
  const openHub = (
    hub: Pick<(typeof origin)[number], "sourceId" | "environmentId">,
    intent?: CodexSignInIntent,
  ) => {
    setStartError(null);
    setLogin({
      environmentId: hub.environmentId,
      sourceId: hub.sourceId,
      provider: "codex",
      ...(intent ? { intent } : {}),
    });
  };
  const addAccount = async (hub: (typeof origin)[number]) => {
    if (!hub.manage || !hub.snapshot || busy || pending) return;
    setStartError(null);
    setBusy(true);
    const result = await command({
      environmentId,
      input: {
        action: "start",
        provider: "codex",
        sourceId: hub.sourceId,
        hubRevision: hub.snapshot.hubRevision,
      },
    });
    setBusy(false);
    if (result._tag === "Success") openHub(hub);
    else {
      setStartError(usageCommandError(result, m));
      refresh();
    }
  };
  const onlyHub = origin.length === 1 ? origin[0] : undefined;
  const add = !manage ? null : pending ? (
    <Button size="sm" onClick={() => openHub(pending)}>
      {gt`Resume sign-in`}
      <span className="max-w-36 truncate">{pending.hub}</span>
    </Button>
  ) : !origin.length ? (
    <Button size="xs" variant="outline" onClick={() => setAdding(true)}>
      <T>Add hub</T>
    </Button>
  ) : onlyHub ? (
    <Button size="sm" disabled={busy || !onlyHub.snapshot} onClick={() => void addAccount(onlyHub)}>
      <PlusIcon />
      <T>Add account</T>
    </Button>
  ) : (
    <Menu>
      <MenuTrigger render={<Button size="sm" disabled={busy} />}>
        <PlusIcon />
        <T>Add account</T>
      </MenuTrigger>
      <MenuPopup align="end">
        {origin.map((hub) => (
          <MenuItem
            key={hub.sourceId}
            disabled={!hub.snapshot || !hub.manage}
            onClick={() => void addAccount(hub)}
          >
            {hub.hub}
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
  const rows = codexFleetRows(view);
  const matchingHubs = endpoint
    ? view.origin.filter((hub) => usageHubOriginsMatch(endpoint, hub.url))
    : [];
  return (
    <SettingsSection
      title={gt`CLIProxy Codex accounts`}
      description={onlyHub?.hub}
      headerAction={
        <div className="flex items-center gap-1">
          {add}
          <Menu>
            <MenuTrigger
              render={
                <Button size="icon-sm" variant="ghost-muted" aria-label={gt`Account options`} />
              }
            >
              <EllipsisIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              {origin.map((hub) => (
                <MenuItem key={hub.sourceId} onClick={() => openHub(hub)}>
                  <T>Manage</T> · {hub.hub}
                  {matchingHubs.length === 1 && matchingHubs[0] === hub
                    ? ` · ${gt`Provider endpoint`}`
                    : null}
                </MenuItem>
              ))}
              {manage && origin.length ? (
                <MenuItem onClick={() => setAdding(true)}>
                  <T>Add hub</T>
                </MenuItem>
              ) : null}
              {origin.length ? <MenuSeparator /> : null}
              <MenuItem
                disabled={view.loading}
                onClick={() => {
                  setStartError(null);
                  refresh();
                }}
              >
                <T>Refresh</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      }
    >
      {startError ? (
        <p role="alert" className="px-4 py-2 text-xs text-destructive">
          {startError}
        </p>
      ) : null}
      {origin.map((hub) => {
        if (!hub.snapshot) {
          return (
            <p role="status" key={hub.sourceId} className="px-4 py-2 text-xs text-muted-foreground">
              {hub.hub} · {hub.loading ? gt`Loading…` : gt`Unavailable`}
            </p>
          );
        }
        if (view.loading || rows.length || view.available.length) return null;
        const accounts = hub.snapshot.accounts.filter((account) => account.provider === "codex");
        if (!accounts.length) return null;
        return (
          <div
            key={hub.sourceId}
            className="flex items-center justify-between gap-2 px-4 py-2 text-xs"
          >
            <span className="min-w-0 truncate text-muted-foreground">
              {hub.hub}
              {accounts.every((account) => account.error) ? ` · ${gt`Unavailable`}` : null}
            </span>
            <Button size="xs" variant="outline" onClick={() => openHub(hub)}>
              <T>Manage</T>
            </Button>
          </div>
        );
      })}
      {!view.loading &&
      !view.failed &&
      !rows.length &&
      origin.length > 0 &&
      origin.every((hub) =>
        hub.snapshot?.accounts.every((account) => account.provider !== "codex"),
      ) ? (
        <p className="px-4 py-3 text-xs text-muted-foreground">{gt`No Codex accounts yet.`}</p>
      ) : null}
      {!view.origin.length ? (
        <p className="px-4 py-3 text-xs text-muted-foreground">
          <T>Add a CLIProxyAPI hub to manage accounts on this Mac.</T>
        </p>
      ) : null}
      {view.failed || (!destination && !view.loading && view.origin.length > 0) ? (
        <p className="px-4 py-2 text-xs text-muted-foreground" role="status">
          {view.failed
            ? gt`Fleet unavailable. Refresh to try again.`
            : gt`Connect a private fleet repository to choose Macs.`}
        </p>
      ) : null}
      {rows.map(({ account, targets }) => (
        <div key={codexAccountKey(account)} className="space-y-1.5 px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-2 text-xs">
              {identity(account.email)}
              {account.workspaceId?.slice(0, 8)}
            </span>
            {destination && view.canSave ? (
              <Button
                size="xs"
                variant="ghost"
                onClick={() => begin(editTargets(destination, account))}
              >
                <T>Edit Macs</T>
              </Button>
            ) : null}
          </div>
          {targets.map(({ target, state, name, hub, intent }) => (
            <div
              key={target.environmentId}
              className="flex min-h-6 flex-wrap items-center justify-between gap-2 text-xs"
            >
              <span className="min-w-0 wrap-anywhere">
                {name}
                {hub || target.sourceId ? (
                  <span className="text-muted-foreground"> · {hub?.hub ?? target.sourceId}</span>
                ) : null}
              </span>
              {intent && hub ? (
                <Button size="xs" variant="outline" onClick={() => openHub(hub, intent)}>
                  <span>
                    {state === "unknown"
                      ? codexStatusLabel(state, m)
                      : state === "pending"
                        ? gt`Resume sign-in`
                        : gt`Sign in`}
                  </span>
                  <span className="sr-only">
                    {name} · {hub.hub}
                  </span>
                </Button>
              ) : (
                <span className={state === "present" ? "text-success" : "text-muted-foreground"}>
                  {codexStatusLabel(state, m)}
                </span>
              )}
            </div>
          ))}
        </div>
      ))}
      {!view.loading &&
        view.available.map(({ hub, account }) => (
          <div
            key={JSON.stringify([hub.sourceId, account.id])}
            className="flex flex-wrap items-center justify-between gap-2 px-4 py-2"
          >
            <span className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {identity(account.email!)}
              {account.workspaceId?.slice(0, 8)} · {hub.hub} ·{" "}
              {account.disabled ? gt`Off` : destination ? gt`Local only` : gt`On`}
            </span>
            {destination && view.canSave ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => begin(enrollment(destination, hub, account))}
              >
                <T>Add to fleet</T>
              </Button>
            ) : null}
          </div>
        ))}
      {adding && config ? (
        <AddUsageLimitSourceDialog
          open
          onOpenChange={setAdding}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          sources={config.settings.usageLimitSources}
        />
      ) : null}
      {login ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) {
              setLogin(null);
              refresh();
            }
          }}
        >
          <DialogPopup className="max-w-2xl">
            <HubAccounts
              {...login}
              rows={login.intent?.destination === destination ? rows : undefined}
            />
          </DialogPopup>
        </Dialog>
      ) : null}
      {edit ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setEdit(null);
          }}
        >
          <DialogPopup>
            <DialogHeader>
              <DialogTitle>
                {edit.change.action === "enroll" ? gt`Add to fleet` : gt`Edit Macs`}
              </DialogTitle>
              <DialogDescription>
                {identity(edit.identity.email)} {edit.identity.workspaceId}
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <div className="space-y-3">
                {targetChoices(view, edit).map(({ label, checked, next, target }) => (
                  <label
                    key={JSON.stringify(target)}
                    className="flex items-center gap-2 text-sm wrap-anywhere"
                  >
                    <Checkbox
                      checked={checked}
                      disabled={busy}
                      onCheckedChange={() => setEdit(next)}
                    />
                    {label}
                  </label>
                ))}
                <p className="text-xs text-muted-foreground">
                  <T>
                    The private fleet repository stores the email, workspace and selected Macs.
                    Removing a Mac keeps its sign-in.
                  </T>
                </p>
                {failed ? (
                  <p role="alert" className="text-sm text-destructive">
                    <T>Could not save. Cancel, refresh and try again.</T>
                  </p>
                ) : null}
              </div>
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setEdit(null)}>
                <T>Cancel</T>
              </Button>
              <Button
                disabled={
                  busy ||
                  !view.canSave ||
                  destination !== edit.destination ||
                  (!edit.targets.length && edit.change.action === "enroll")
                }
                onClick={() => void commit()}
              >
                {!edit.targets.length && edit.change.action === "update"
                  ? gt`Remove from fleet`
                  : gt`Save`}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      ) : null}
    </SettingsSection>
  );
}
