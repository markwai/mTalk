import { useAtomRefresh } from "@effect/atom-react";
import { codexAccountKey } from "@t3tools/contracts";
import {
  codexStatusLabel,
  type CodexFleetPanel,
  editTargets,
  enrollment,
  targetChoices,
  type CodexEdit,
} from "@t3tools/client-runtime/mtalk/usage/codexFleet";
import { useGT, useMessages, T } from "gt-react-native";
import { useState } from "react";
import { View, Switch } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useAtomCommand } from "../../state/use-atom-command";
import { CodexIdentity, HubAccountsButton } from "./HubAccounts";
import { codexFleetAtom, usageSourceAtoms } from "./state";

export function CodexFleetAccounts({ view, rows }: CodexFleetPanel) {
  const m = useMessages();
  const gt = useGT();
  const { environmentId } = view;
  const refresh = useAtomRefresh(codexFleetAtom(environmentId));
  const save = useAtomCommand(usageSourceAtoms.codexFleetSave, { reportFailure: false });
  const [edit, setEdit] = useState<CodexEdit | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const { destination } = view;
  const pending = view.origin.find((hub) =>
    hub.snapshot?.pending.some((session) => session.provider === "codex"),
  );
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
        <Button
          tone="text"
          label={gt`Refresh`}
          disabled={busy || !!edit || view.loading}
          onPress={refresh}
        />
      </View>
      {edit ? (
        <>
          <CodexIdentity email={edit.identity.email} workspace={edit.identity.workspaceId} />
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
              <T>Could not save. Cancel, refresh and try again.</T>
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
              {hub.snapshot && hub.manage && !pending ? (
                <HubAccountsButton
                  environmentId={environmentId}
                  sourceId={hub.sourceId}
                  provider="codex"
                  label={gt`Add account`}
                  startRevision={hub.snapshot.hubRevision}
                  hubLabel={hub.hub}
                />
              ) : null}
              <HubAccountsButton
                environmentId={environmentId}
                sourceId={hub.sourceId}
                provider="codex"
                hubLabel={hub.hub}
                label={pending === hub && hub.manage ? gt`Resume sign-in` : gt`Manage`}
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
          {rows.map(({ account, targets }) => (
            <View className="border-t border-border-subtle" key={codexAccountKey(account)}>
              <View className="flex-row flex-wrap items-center justify-between">
                <CodexIdentity email={account.email} workspace={account.workspaceId} />
                {destination && view.canSave ? (
                  <Button
                    tone="text"
                    label={gt`Edit Macs`}
                    onPress={() => setEdit(editTargets(destination, account))}
                  />
                ) : null}
              </View>
              {targets.map(({ target, name, state, hub, intent }) => (
                <View
                  key={target.environmentId}
                  className="min-h-11 flex-row flex-wrap items-center justify-between gap-1"
                >
                  <Text className="shrink text-sm text-foreground">
                    {[name, hub?.hub ?? target.sourceId].filter(Boolean).join(" · ")}
                  </Text>
                  {intent && hub ? (
                    <HubAccountsButton
                      environmentId={target.environmentId}
                      sourceId={hub.sourceId}
                      provider="codex"
                      label={
                        state === "unknown"
                          ? codexStatusLabel(state, m)
                          : state === "pending"
                            ? gt`Resume sign-in`
                            : gt`Sign in`
                      }
                      intent={intent}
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
                  <CodexIdentity email={account.email!} workspace={account.workspaceId} />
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
