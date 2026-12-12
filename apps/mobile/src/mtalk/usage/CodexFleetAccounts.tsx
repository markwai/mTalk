import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { codexAccountKey, type EnvironmentId } from "@t3tools/contracts";
import {
  codexStatusLabel,
  editTargets,
  enrollment,
  targetChoices,
  type CodexEdit,
} from "@t3tools/client-runtime/mtalk/usage/codexFleet";
import { useGT, useMessages, T } from "gt-react-native";
import { useState } from "react";
import { Pressable, View, Switch } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useAtomCommand } from "../../state/use-atom-command";
import { HubAccountsButton } from "./HubAccounts";
import { codexFleetAtom, usageSourceAtoms } from "./state";

function Identity({ email, workspace }: { email: string; workspace: string | undefined }) {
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

export function CodexFleetAccounts({ environmentId }: { environmentId: EnvironmentId }) {
  const m = useMessages();
  const gt = useGT();
  const view = useAtomValue(codexFleetAtom(environmentId));
  const refresh = useAtomRefresh(codexFleetAtom(environmentId));
  const save = useAtomCommand(usageSourceAtoms.codexFleetSave, { reportFailure: false });
  const [edit, setEdit] = useState<CodexEdit | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const { destination } = view;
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
  return (
    <View className="gap-2 border-t border-border-subtle px-4 py-3">
      <View className="flex-row flex-wrap items-center justify-between">
        <Text className="font-t3-medium text-foreground">
          <T>CLIProxy Codex accounts</T>
        </Text>
        <Button tone="text" label={gt`Refresh`} disabled={busy || view.loading} onPress={refresh} />
      </View>
      {edit ? (
        <>
          <Text className="text-sm text-foreground">
            {edit.identity.email} {edit.identity.workspaceId}
          </Text>
          {targetChoices(view, edit).map(({ target, label, checked, next }) => (
            <View
              key={JSON.stringify(target)}
              className="min-h-11 flex-row items-center justify-between gap-2"
            >
              <Text className="shrink text-sm text-foreground">{label}</Text>
              <Switch
                accessibilityLabel={label}
                value={checked}
                disabled={busy}
                onValueChange={() => setEdit(next)}
              />
            </View>
          ))}
          <Text className="text-sm text-foreground-muted">
            <T>
              The private fleet repository stores the email, workspace and selected Macs. Removing a
              Mac keeps its sign-in.
            </T>
          </Text>
          {failed ? (
            <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
              <T>Could not save. Close and refresh before trying again.</T>
            </Text>
          ) : null}
          <View className="flex-row flex-wrap gap-2">
            <Button
              label={gt`Cancel`}
              disabled={busy}
              onPress={() => {
                setFailed(false);
                setEdit(null);
              }}
            />
            <Button
              tone="primary"
              label={
                !edit.targets.length && edit.change.action === "update"
                  ? gt`Remove from fleet`
                  : gt`Save`
              }
              disabled={
                busy ||
                !view.canSave ||
                destination !== edit.destination ||
                (!edit.targets.length && edit.change.action === "enroll")
              }
              onPress={() => void commit()}
            />
          </View>
        </>
      ) : (
        <>
          {view.origin.map((hub) => (
            <View
              key={hub.sourceId}
              className="flex-row flex-wrap items-center justify-between gap-1"
            >
              <Text className="shrink text-sm text-foreground">
                {hub.hub} {hub.loading ? gt`Loading…` : !hub.snapshot ? gt`Unavailable` : null}
              </Text>
              <HubAccountsButton
                environmentId={environmentId}
                sourceId={hub.sourceId}
                provider="codex"
                label={gt`Manage`}
              />
            </View>
          ))}
          {!view.origin.length ? (
            <Text className="text-sm text-foreground-muted">
              <T>Add a CLIProxyAPI hub to manage accounts on this Mac.</T>
            </Text>
          ) : null}
          {view.failed || (!destination && !view.loading && view.origin.length > 0) ? (
            <Text className="text-sm text-foreground-muted">
              {view.failed
                ? gt`Fleet unavailable. Refresh to try again.`
                : gt`Connect a private fleet repository to choose Macs.`}
            </Text>
          ) : null}
          {view.rows.map(({ account, targets, ambiguousEmail }) => (
            <View className="border-t border-border-subtle" key={codexAccountKey(account)}>
              <View className="flex-row flex-wrap items-center justify-between">
                <Identity email={account.email} workspace={account.workspaceId} />
                {destination && view.canSave ? (
                  <Button
                    tone="text"
                    label={gt`Edit Macs`}
                    onPress={() => setEdit(editTargets(destination, account))}
                  />
                ) : null}
              </View>
              {targets.map(({ target, name, state, hub, actionable }) => (
                <View
                  key={target.environmentId}
                  className="min-h-11 flex-row flex-wrap items-center justify-between gap-1"
                >
                  <Text className="shrink text-sm text-foreground">
                    {[name, hub?.hub ?? target.sourceId].filter(Boolean).join(" · ")}
                  </Text>
                  {actionable && hub?.snapshot ? (
                    <HubAccountsButton
                      environmentId={target.environmentId}
                      sourceId={hub.sourceId}
                      provider="codex"
                      label={state === "pending" ? gt`Resume sign-in` : gt`Sign in`}
                      intent={{
                        name,
                        ambiguousEmail,
                        identity: {
                          email: account.email,
                          ...(account.workspaceId ? { workspaceId: account.workspaceId } : {}),
                        },
                        revision: hub.snapshot.hubRevision,
                      }}
                    />
                  ) : (
                    <Text className="text-sm text-foreground-muted">
                      {codexStatusLabel(state, m)}
                    </Text>
                  )}
                </View>
              ))}
            </View>
          ))}
          {!view.loading &&
            view.available.map(({ hub, account }) => (
              <View
                key={JSON.stringify([hub.sourceId, account.id])}
                className="flex-row flex-wrap items-center justify-between gap-1 border-t border-border-subtle"
              >
                <View className="min-w-0 shrink">
                  <Identity email={account.email!} workspace={account.workspaceId} />
                  <Text className="text-xs text-foreground-muted">
                    {hub.hub} · {account.disabled ? gt`Off` : destination ? gt`Local only` : gt`On`}
                  </Text>
                </View>
                {destination && view.canSave ? (
                  <Button
                    tone="text"
                    label={gt`Add to fleet`}
                    onPress={() => setEdit(enrollment(destination, hub, account))}
                  />
                ) : null}
              </View>
            ))}
        </>
      )}
    </View>
  );
}
