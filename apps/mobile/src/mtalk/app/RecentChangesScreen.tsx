import { useAtomValue } from "@effect/atom-react";
import type { StaticScreenProps } from "@react-navigation/native";
import {
  canConfirmMtalkPendingChange,
  canUndoMtalkConfigChange,
  formatMtalkConfigFullValue,
  isMtalkConfigDiffTruncated,
  mtalkConfigActorKind,
  mtalkConfigChangesInput,
  mtalkConfigCommandError,
  mtalkConfigDiffTarget,
  mtalkConfigUndoNeedsReview,
  summarizeMtalkConfigValue,
  type MtalkConfigActorKind,
} from "@t3tools/client-runtime/mtalk/app";
import {
  MTALK_CONFIG_CHANGES_DEFAULT_LIMIT,
  MTALK_CONFIG_CHANGES_MAX_LIMIT,
  type EnvironmentId,
  type MtalkConfigChange,
  type MtalkConfigDiff,
  type MtalkPendingChange,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Modal, Platform, ScrollView as ModalScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SettingsScreen } from "../../features/settings/components/SettingsScreen";
import { SettingsSection } from "../../features/settings/components/SettingsSection";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { mtalkAppEnvironment } from "./state";
import { useSettingsChatTargets } from "./settingsChatProject";

const PAGE_SIZE = 20;

type Review =
  | { readonly kind: "approve"; readonly pending: MtalkPendingChange }
  | { readonly kind: "undo"; readonly change: MtalkConfigChange }
  | { readonly kind: "inspect"; readonly diff: MtalkConfigDiff };

function ActorLabel({ kind }: { kind: MtalkConfigActorKind }) {
  switch (kind) {
    case "settings":
      return <T>Settings</T>;
    case "cli":
      return <T>mtalk CLI</T>;
    case "thread":
      return <T>Agent thread</T>;
    case "agent":
      return <T>Agent</T>;
  }
}

function ChangeRow(props: {
  readonly diff: MtalkConfigDiff;
  readonly separated: boolean;
  readonly meta: ReactNode;
  readonly action: ReactNode;
  readonly onInspect: () => void;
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
      <View className="flex-row flex-wrap gap-2">
        {isMtalkConfigDiffTruncated(props.diff) ? (
          <Button
            label={gt`Show full values`}
            tone="text"
            size="compact"
            onPress={props.onInspect}
          />
        ) : null}
        {props.action}
      </View>
    </View>
  );
}

function FullValue({ label, value }: { label: string; value: string }) {
  return (
    <View className="gap-1">
      <Text className="text-sm font-medium text-foreground-muted">{label}</Text>
      <Text
        className="rounded-xl border border-border-subtle p-3 font-mono text-sm text-foreground"
        selectable
      >
        {value}
      </Text>
    </View>
  );
}

/** The whole redacted before and after, so Approve and Undo never act on a value cut short. */
function ReviewModal(props: {
  readonly review: Review | null;
  /** Set while the machine is away, write access is gone, or another action is running. */
  readonly disabled: boolean;
  readonly machine: string;
  readonly onClose: () => void;
  readonly onConfirm: (review: Review) => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const review = props.review;
  if (review === null) return null;
  const diff =
    review.kind === "approve"
      ? review.pending.diff
      : review.kind === "undo"
        ? review.change.diff
        : review.diff;
  const unset = gt`unset`;
  const before = formatMtalkConfigFullValue(diff.before, diff.beforeExists) ?? unset;
  const after = formatMtalkConfigFullValue(diff.after, diff.afterExists) ?? unset;
  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={props.onClose}
    >
      <View
        className="flex-1 bg-screen"
        style={{
          // Android draws the sheet under the status bar; iOS page sheets start below it.
          paddingTop: Platform.OS === "android" ? insets.top : 0,
          paddingBottom: Math.max(insets.bottom, 18),
        }}
      >
        <ModalScrollView contentContainerClassName="gap-4 p-5">
          <Text className="text-xl font-semibold text-foreground">
            {review.kind === "approve"
              ? gt`Approve this change?`
              : review.kind === "undo"
                ? gt`Undo this change?`
                : gt`Change details`}
          </Text>
          <Text className="font-mono text-sm text-foreground-muted" selectable>
            {mtalkConfigDiffTarget(diff)}
          </Text>
          {review.kind === "inspect" ? null : (
            <Text className="text-sm text-warning-foreground">
              {gt`This change can run code on ${{ machine: props.machine }}. Read the full values before you continue.`}
            </Text>
          )}
          {review.kind === "undo" ? (
            <>
              <FullValue label={gt`Now`} value={after} />
              <FullValue label={gt`After undo`} value={before} />
            </>
          ) : (
            <>
              <FullValue label={gt`Before`} value={before} />
              <FullValue label={gt`After`} value={after} />
            </>
          )}
        </ModalScrollView>
        <View className="flex-row justify-end gap-2 border-t border-border-subtle px-5 pt-3">
          <Button
            label={review.kind === "inspect" ? gt`Close` : gt`Cancel`}
            tone="secondary"
            onPress={props.onClose}
          />
          {review.kind === "inspect" ? null : (
            <Button
              label={
                review.kind === "approve"
                  ? gt`Approve`
                  : gt({
                      context: "confirm button, reverts a reviewed settings change",
                    })`Undo change`
              }
              tone="primary"
              disabled={props.disabled}
              onPress={() => props.onConfirm(review)}
            />
          )}
        </View>
      </View>
    </Modal>
  );
}

type ChangesData = {
  readonly changes: ReadonlyArray<MtalkConfigChange>;
  readonly pending: ReadonlyArray<MtalkPendingChange>;
};

function RecentChangesList(props: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly machine: string;
}) {
  const { environmentId, connected } = props;
  const gt = useGT();
  const [all, setAll] = useState(false);
  const latest = useEnvironmentQuery(
    mtalkAppEnvironment.changes({ environmentId, input: mtalkConfigChangesInput(false) }),
  );
  // Past the latest 50, every retained change; the latest stay on screen while it loads.
  const retained = useEnvironmentQuery(
    all
      ? mtalkAppEnvironment.changes({ environmentId, input: mtalkConfigChangesInput(true) })
      : null,
  );
  const query = retained.error ? retained : latest;
  const canUndo = useAtomValue(mtalkAppEnvironment.revert.permissionAtom(environmentId));
  const canApprove = useAtomValue(mtalkAppEnvironment.confirm.permissionAtom(environmentId));
  const acted = useAtomValue(mtalkAppEnvironment.acted(environmentId));
  const revert = useAtomCommand(mtalkAppEnvironment.revert, { reportFailure: false });
  const confirm = useAtomCommand(mtalkAppEnvironment.confirm, { reportFailure: false });
  const [busy, setBusy] = useState<string | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [visible, setVisible] = useState(PAGE_SIZE);
  // The last list stays on screen while the machine is away, read-only.
  const [cached, setCached] = useState<ChangesData | null>(null);
  const fetched = retained.data ?? latest.data;
  if (fetched !== null && fetched !== cached) setCached(fetched);
  const data = fetched ?? cached;

  const report = (title: string, message: string | null) => {
    if (message !== null) Dialog.alert(title, message || undefined);
  };
  // The command settles once the list has refetched, so the row stays busy until it updates.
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
  const canAct = (id: string, permitted: boolean) =>
    connected && permitted && busy === null && !acted.has(id);
  const runReview = (entry: Review) => {
    setReview(null);
    if (
      entry.kind === "approve" &&
      canConfirmMtalkPendingChange(entry.pending) &&
      canAct(entry.pending.pendingId, canApprove)
    ) {
      void approve(entry.pending.pendingId, entry.pending.confirmationToken);
    } else if (entry.kind === "undo" && canAct(entry.change.changeId, canUndo)) {
      void undo(entry.change.changeId);
    }
  };

  const refresh = () => {
    latest.refresh();
    if (all) retained.refresh();
  };
  const pending = data?.pending ?? [];
  const allChanges = data?.changes ?? [];
  const changes = allChanges.slice(0, visible);
  const moreRetained = !all && allChanges.length >= MTALK_CONFIG_CHANGES_DEFAULT_LIMIT;
  const showMore = () => {
    setVisible(visible + PAGE_SIZE);
    if (moreRetained && visible + PAGE_SIZE >= allChanges.length) setAll(true);
  };
  // Done here, but the refetch has not shown it yet: keep the row's button off until it does.
  const awaitingRefresh =
    busy === null &&
    (pending.some((entry) => acted.has(entry.pendingId)) ||
      allChanges.some((change) => canUndoMtalkConfigChange(change) && acted.has(change.changeId)));
  const reviewing =
    review === null || review.kind === "inspect"
      ? null
      : review.kind === "approve"
        ? { id: review.pending.pendingId, permitted: canApprove }
        : { id: review.change.changeId, permitted: canUndo };
  return (
    <>
      {query.error && connected ? (
        <Text className="px-1 text-sm text-danger-foreground">{query.error}</Text>
      ) : null}
      <View className="flex-row">
        <Button
          label={gt`Refresh`}
          tone="text"
          size="compact"
          disabled={!connected || (!awaitingRefresh && (latest.isPending || retained.isPending))}
          onPress={refresh}
        />
      </View>
      {awaitingRefresh ? (
        <Text className="px-1 text-sm text-foreground-muted">
          <T>Done. Refresh if the list has not updated yet.</T>
        </Text>
      ) : null}
      {pending.length > 0 ? (
        <SettingsSection title={gt`Waiting for approval`}>
          {pending.map((entry, index) => (
            <ChangeRow
              key={entry.pendingId}
              diff={entry.diff}
              separated={index > 0}
              onInspect={() => setReview({ kind: "inspect", diff: entry.diff })}
              meta={<ActorLabel kind={mtalkConfigActorKind(entry.actor)} />}
              action={
                canConfirmMtalkPendingChange(entry) ? (
                  <Button
                    label={gt`Approve`}
                    tone="secondary"
                    size="compact"
                    disabled={!canAct(entry.pendingId, canApprove)}
                    loading={busy === entry.pendingId}
                    onPress={() => setReview({ kind: "approve", pending: entry })}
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
            onInspect={() => setReview({ kind: "inspect", diff: change.diff })}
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
                  disabled={!canAct(change.changeId, canUndo)}
                  loading={busy === change.changeId}
                  onPress={() =>
                    mtalkConfigUndoNeedsReview(change)
                      ? setReview({ kind: "undo", change })
                      : void undo(change.changeId)
                  }
                />
              ) : null
            }
          />
        ))}
        {data !== null && allChanges.length === 0 ? (
          <Text className="p-4 text-sm text-foreground-muted">
            <T>
              Changes made by a Settings chat or the mtalk CLI show here for 30 days, with Undo.
            </T>
          </Text>
        ) : null}
      </SettingsSection>
      {allChanges.length > changes.length || moreRetained ? (
        <View className="flex-row">
          <Button label={gt`Show more`} tone="text" size="compact" onPress={showMore} />
        </View>
      ) : all && changes.length >= MTALK_CONFIG_CHANGES_MAX_LIMIT ? (
        <Text className="px-1 text-sm text-foreground-muted">
          {gt`Showing the latest ${{ count: MTALK_CONFIG_CHANGES_MAX_LIMIT }} changes.`}
        </Text>
      ) : null}
      <ReviewModal
        review={review}
        disabled={reviewing === null || !canAct(reviewing.id, reviewing.permitted)}
        machine={props.machine}
        onClose={() => setReview(null)}
        onConfirm={runReview}
      />
    </>
  );
}

/** Settings → Your mTalk App → Recent changes on one machine, with Undo (A9). */
export function MtalkRecentChangesRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId?: EnvironmentId } | undefined>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const targets = useSettingsChatTargets();
  const { environments } = useEnvironments();
  // The page stays on the machine it opened for, even if Settings' selection changes meanwhile.
  const environmentId = route.params?.environmentId ?? targets[0]?.environmentId ?? null;
  const environment =
    environments.find((candidate) => candidate.environmentId === environmentId) ?? null;
  const connected = environment?.connection.phase === "connected";
  const machine = environment?.label ?? environmentId;
  return (
    <SettingsScreen title={gt`Recent changes`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {environmentId === null ? (
          <Text className="px-1 text-sm text-foreground-muted">
            <T>Connect a machine running an mTalk that includes Your mTalk App.</T>
          </Text>
        ) : (
          <>
            <Text className="px-1 text-sm font-medium text-foreground">
              {gt`On ${{ machine }}`}
            </Text>
            {connected ? null : (
              <Text className="px-1 text-sm text-foreground-muted">
                <T>This machine is disconnected. Reconnect to undo or approve changes.</T>
              </Text>
            )}
            <RecentChangesList
              key={environmentId}
              environmentId={environmentId}
              connected={connected}
              machine={environment?.label ?? environmentId}
            />
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
