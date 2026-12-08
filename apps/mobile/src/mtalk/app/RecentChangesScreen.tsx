import { useAtomValue } from "@effect/atom-react";
import {
  canConfirmMtalkPendingChange,
  canUndoMtalkConfigChange,
  mtalkConfigActorKind,
  mtalkConfigCommandError,
  mtalkConfigDiffTarget,
  summarizeMtalkConfigValue,
  type MtalkConfigActorKind,
} from "@t3tools/client-runtime/mtalk/app";
import type { EnvironmentId, MtalkConfigDiff } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SettingsScreen } from "../../features/settings/components/SettingsScreen";
import { SettingsSection } from "../../features/settings/components/SettingsSection";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { mtalkAppEnvironment } from "./state";
import { useSettingsChatProject } from "./settingsChatProject";

const VISIBLE_CHANGES = 20;

function ActorLabel({ kind }: { kind: MtalkConfigActorKind }) {
  switch (kind) {
    case "settings":
      return <T>Settings</T>;
    case "cli":
      return <T>mtalk CLI</T>;
    case "chat":
      return <T>Settings chat</T>;
    case "agent":
      return <T>Agent</T>;
  }
}

function ChangeRow(props: {
  readonly diff: MtalkConfigDiff;
  readonly separated: boolean;
  readonly meta: ReactNode;
  readonly action: ReactNode;
}) {
  const gt = useGT();
  const before = summarizeMtalkConfigValue(props.diff.before, props.diff.beforeExists) ?? gt`unset`;
  const after = summarizeMtalkConfigValue(props.diff.after, props.diff.afterExists) ?? gt`unset`;
  return (
    <View className={props.separated ? "gap-1 border-t border-border-subtle p-4" : "gap-1 p-4"}>
      <Text className="font-mono text-sm text-foreground" selectable>
        {mtalkConfigDiffTarget(props.diff)}
      </Text>
      <Text className="font-mono text-sm text-foreground-muted" selectable>
        {before} → {after}
      </Text>
      <Text className="text-sm text-foreground-muted">{props.meta}</Text>
      {props.action}
    </View>
  );
}

function RecentChangesList({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const query = useEnvironmentQuery(mtalkAppEnvironment.changes({ environmentId, input: {} }));
  const canUndo = useAtomValue(mtalkAppEnvironment.revert.permissionAtom(environmentId));
  const canApprove = useAtomValue(mtalkAppEnvironment.confirm.permissionAtom(environmentId));
  const revert = useAtomCommand(mtalkAppEnvironment.revert, { reportFailure: false });
  const confirm = useAtomCommand(mtalkAppEnvironment.confirm, { reportFailure: false });
  const [busy, setBusy] = useState<string | null>(null);

  const report = (title: string, message: string | null) => {
    if (message !== null) Dialog.alert(title, message || undefined);
  };
  const undo = async (changeId: string) => {
    setBusy(changeId);
    const result = await revert({ environmentId, input: { changeId } });
    setBusy(null);
    report(gt`Could not undo the change`, mtalkConfigCommandError(result));
  };
  const approve = async (pendingId: string, confirmationToken: string) => {
    setBusy(pendingId);
    const result = await confirm({ environmentId, input: { pendingId, confirmationToken } });
    setBusy(null);
    report(gt`Could not apply the change`, mtalkConfigCommandError(result));
  };

  const pending = query.data?.pending ?? [];
  const changes = (query.data?.changes ?? []).slice(0, VISIBLE_CHANGES);
  return (
    <>
      {query.error ? (
        <Text className="px-1 text-sm text-danger-foreground">{query.error}</Text>
      ) : null}
      {pending.length > 0 ? (
        <SettingsSection title={gt`Waiting for approval`}>
          {pending.map((entry, index) => (
            <ChangeRow
              key={entry.pendingId}
              diff={entry.diff}
              separated={index > 0}
              meta={<ActorLabel kind={mtalkConfigActorKind(entry.actor)} />}
              action={
                canConfirmMtalkPendingChange(entry) ? (
                  <Button
                    label={gt`Approve`}
                    tone="secondary"
                    size="compact"
                    disabled={!canApprove || busy !== null}
                    loading={busy === entry.pendingId}
                    onPress={() => void approve(entry.pendingId, entry.confirmationToken)}
                  />
                ) : null
              }
            />
          ))}
        </SettingsSection>
      ) : null}
      <SettingsSection title={gt`Recent changes`}>
        {changes.map((change, index) => (
          <ChangeRow
            key={change.changeId}
            diff={change.diff}
            separated={index > 0}
            meta={
              <>
                <ActorLabel kind={mtalkConfigActorKind(change.actor)} /> ·{" "}
                <RelativeTime timestamp={change.appliedAt} />
                {change.revertedAt !== null ? (
                  <>
                    {" · "}
                    <T>Undone</T>
                  </>
                ) : null}
              </>
            }
            action={
              canUndoMtalkConfigChange(change) ? (
                <Button
                  label={gt({ context: "verb, reverts a settings change" })`Undo`}
                  tone="secondary"
                  size="compact"
                  disabled={!canUndo || busy !== null}
                  loading={busy === change.changeId}
                  onPress={() => void undo(change.changeId)}
                />
              ) : null
            }
          />
        ))}
        {query.isSuccess && changes.length === 0 ? (
          <Text className="p-4 text-sm text-foreground-muted">
            <T>
              Changes made by a Settings chat or the mtalk CLI show here for 30 days, with Undo.
            </T>
          </Text>
        ) : null}
      </SettingsSection>
    </>
  );
}

/** Settings → Your mTalk App → Recent changes, with Undo (A9). */
export function MtalkRecentChangesRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const project = useSettingsChatProject();
  return (
    <SettingsScreen title={gt`Recent changes`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {project === null ? (
          <Text className="px-1 text-sm text-foreground-muted">
            <T>Connect a machine running an mTalk that includes Your mTalk App.</T>
          </Text>
        ) : (
          <RecentChangesList environmentId={project.environmentId} />
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
