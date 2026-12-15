import { useAtomValue } from "@effect/atom-react";
import {
  destinationAvailable,
  threadKey,
  type Workstream,
} from "@t3tools/client-runtime/mtalk/workstreams";
import { EnvironmentId, ThreadId, type WorkstreamSendReceipt } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, TextInput, View } from "react-native";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { cn } from "../../lib/cn";
import { useStableCallback } from "../../lib/useStableCallback";
import { uuidv4 } from "../../lib/uuid";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { environmentPresentations } from "../../state/presentation";
import { workstreamPendingSendKey } from "./logic";
import { useWorkstreamSend } from "./operations";
import {
  EMPTY_WORKSTREAM_COMPOSER_DRAFT,
  editWorkstreamComposerDraft,
  selectWorkstreamComposerTarget,
  updateWorkstreamComposerDraft,
  useWorkstreamAvailability,
  useWorkstreams,
  workstreamComposerDraftsAtom,
  workstreamComposerTarget,
  workstreamTargetActionId,
} from "./state";

export function WorkstreamComposer(props: {
  readonly workstream: Workstream;
  readonly machine: EnvironmentId | null;
  readonly receipts: readonly WorkstreamSendReceipt[];
  readonly onOpenThread: (ref: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }) => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { colors } = useControlTheme();
  const availability = useWorkstreamAvailability(props.machine);
  const linkedMap = useLinkedEnvironments(props.machine);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const composerDrafts = useAtomValue(workstreamComposerDraftsAtom);
  const sendWorkstreamMessage = useWorkstreamSend();
  const [sendingFor, setSendingFor] = useState<string | null>(null);

  const workstreamName = props.workstream.name;
  const draft = composerDrafts[workstreamName] ?? EMPTY_WORKSTREAM_COMPOSER_DRAFT;
  const sending = sendingFor === workstreamName;
  const retry = draft.pendingSend;

  // Match server delivery.ts: snoozed and waiting threads refuse direct sends.
  const openMembers = props.workstream.threads.filter(
    (t) =>
      !t.scheduled && !t.settledAt && !t.snoozed && !t.waiting && t.environmentId === props.machine,
  );
  const remoteMembers = props.workstream.threads.filter(
    (t) => !t.scheduled && !t.settledAt && t.environmentId !== props.machine,
  );

  const activeTarget = workstreamComposerTarget(draft, props.machine);
  const { machineStatuses } = useWorkstreams();
  const machineStatus = props.machine ? machineStatuses.get(props.machine) : undefined;
  const available =
    activeTarget !== null &&
    destinationAvailable(activeTarget, props.machine, machineStatus, props.workstream.threads);

  const selectedMember =
    activeTarget?.type === "thread" && available
      ? openMembers.find((m) => m.threadId === activeTarget.threadId)
      : undefined;
  const targetLabel =
    draft.target.type === "auto"
      ? gt`Auto`
      : draft.target.type === "lead"
        ? gt`Ask lead`
        : draft.target.type === "new"
          ? gt`New thread`
          : (selectedMember?.title ?? gt`Thread`);

  const menuLabel =
    !activeTarget && props.machine
      ? gt`Move to ${{ machine: presentations.get(props.machine)?.entry.target.label ?? props.machine }}`
      : gt`Send to: ${{ target: targetLabel }}`;

  const menuActions = [
    ...(machineStatus?.mode
      ? [
          {
            id: workstreamTargetActionId(props.machine, "auto"),
            title: gt`Auto · answer, route or start work`,
            state: activeTarget?.type === "auto" ? ("on" as const) : ("off" as const),
          },
          {
            id: workstreamTargetActionId(props.machine, "lead"),
            title: gt`Ask lead · answer only`,
            state: activeTarget?.type === "lead" ? ("on" as const) : ("off" as const),
          },
        ]
      : []),
    {
      id: workstreamTargetActionId(props.machine, "new"),
      title: gt`New thread`,
      state: activeTarget?.type === "new" ? ("on" as const) : ("off" as const),
    },
    ...openMembers.map((m) => ({
      id: `thread:${threadKey(m)}`,
      title: m.title,
      state: selectedMember === m ? ("on" as const) : ("off" as const),
    })),
    ...remoteMembers.map((m) => {
      const label = presentations.get(m.environmentId)?.entry.target.label ?? m.environmentId;
      return {
        id: `remote:${m.environmentId}\n${m.threadId}`,
        title: m.title,
        subtitle: gt`Open on ${{ machine: label }}`,
        state: "off" as const,
      };
    }),
  ];

  const selectTarget = useStableCallback((id: string) => {
    if (props.machine)
      selectWorkstreamComposerTarget(workstreamName, props.machine, id, openMembers);
  });

  const canSend =
    available &&
    !sending &&
    availability.canOperate &&
    props.machine !== null &&
    draft.text.trim().length > 0;

  const handleSend = async () => {
    const trimmed = draft.text.trim();
    const targetMachine = props.machine;
    if (!canSend || !targetMachine || !activeTarget) return;
    const key = workstreamPendingSendKey({
      workstreamName,
      machine: targetMachine,
      target: activeTarget,
      text: trimmed,
    });
    const sendId = retry?.key === key ? retry.sendId : uuidv4();
    updateWorkstreamComposerDraft(workstreamName, {
      pendingSend: { key, sendId },
      error: null,
    });
    setSendingFor(workstreamName);
    const linkedIds = new Set<EnvironmentId>(linkedMap.keys());
    const result = await sendWorkstreamMessage({
      workstream: props.workstream,
      machine: targetMachine,
      target: activeTarget,
      text: trimmed,
      sendId,
      linkedIds,
    });
    setSendingFor((current) => (current === workstreamName ? null : current));
    updateWorkstreamComposerDraft(
      workstreamName,
      (current) => {
        if (!result.ok) return { ...current, error: result.error };
        if (result.receipt.status === "refused")
          return {
            ...current,
            pendingSend: null,
            error: result.receipt.why || gt`Could not deliver message.`,
          };
        return {
          ...current,
          pendingSend: null,
          error: null,
          ...(current.text.trim() === trimmed && current.textMachine === targetMachine
            ? { text: "", textMachine: null }
            : {}),
        };
      },
      sendId,
    );
  };

  const recentReceipts = props.receipts.slice(0, 3);

  return (
    <KeyboardStickyView offset={{ closed: 0, opened: Math.max(0, insets.bottom - 8) }}>
      <View
        className="border-t border-border bg-screen px-3 pt-2"
        style={{ paddingBottom: Math.max(insets.bottom, 10) }}
      >
        {recentReceipts.length > 0 ? (
          <View className="mb-2 gap-1.5">
            {recentReceipts.map((r) => {
              const statusLabel =
                r.status === "queued"
                  ? gt`Queued`
                  : r.status === "started"
                    ? gt`Started`
                    : r.status === "refused"
                      ? gt`Refused`
                      : gt`Sent`;
              const targetTitle = r.title ?? r.why;
              const openable = r.environmentId !== undefined && r.threadId !== undefined;
              return (
                <Pressable
                  key={r.sendId}
                  accessibilityRole={openable ? "button" : "text"}
                  disabled={!openable}
                  onPress={() => {
                    if (r.environmentId && r.threadId) {
                      props.onOpenThread({
                        environmentId: r.environmentId,
                        threadId: r.threadId,
                      });
                    }
                  }}
                  className="flex-row items-center justify-between gap-2 rounded-lg bg-subtle px-3 py-1.5 active:opacity-70"
                >
                  <View className="min-w-0 flex-1">
                    <Text textRole="caption" numberOfLines={1} className="text-foreground">
                      {r.text}
                    </Text>
                    <Text
                      textRole="caption"
                      numberOfLines={1}
                      className={
                        r.status === "refused" ? "text-danger-foreground" : "text-foreground-muted"
                      }
                    >
                      {targetTitle ? `${statusLabel} · ${targetTitle}` : statusLabel}
                    </Text>
                  </View>
                  {openable ? (
                    <SymbolView
                      name="chevron.right"
                      size={11}
                      tintColorClassName="accent-icon-muted"
                    />
                  ) : null}
                </Pressable>
              );
            })}
          </View>
        ) : null}

        <View className="mb-1.5 flex-row items-center justify-between gap-2">
          <Menu
            key={props.machine}
            actions={menuActions}
            onPressAction={({ nativeEvent }) => {
              const id = nativeEvent.event;
              if (id.startsWith("remote:")) {
                const [envId, threadId] = id.slice("remote:".length).split("\n");
                if (envId && threadId) {
                  props.onOpenThread({
                    environmentId: EnvironmentId.make(envId),
                    threadId: ThreadId.make(threadId),
                  });
                }
              } else {
                selectTarget(id);
              }
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={menuLabel}
              hitSlop={4}
              className="min-h-[36px] flex-row items-center gap-1 rounded-full bg-subtle px-3 py-1.5 active:opacity-70"
            >
              <Text
                textRole="caption"
                numberOfLines={1}
                className="max-w-[240px] font-t3-medium text-foreground"
              >
                {menuLabel}
              </Text>
              <SymbolView name="chevron.down" size={10} tintColorClassName="accent-icon-muted" />
            </Pressable>
          </Menu>
          {availability.reason ? (
            <Text
              textRole="caption"
              numberOfLines={1}
              className="min-w-0 flex-1 text-right text-foreground-muted"
            >
              {availability.reason}
            </Text>
          ) : null}
        </View>

        {!available && availability.canOperate ? (
          <Text textRole="caption" className="mb-1.5 text-foreground-muted">
            {(activeTarget?.type === "auto" || activeTarget?.type === "lead") &&
            machineStatus &&
            !machineStatus.mode
              ? gt`Update this server to use Auto and Ask lead. You can choose a thread or start new work.`
              : activeTarget?.type === "auto" && machineStatus?.mode
                ? gt`Auto needs an available organizer. Choose the lead, a thread or new work.`
                : gt`Destination unavailable. Choose another destination to send.`}
          </Text>
        ) : null}
        {!activeTarget && retry && draft.text ? (
          <Text textRole="caption" className="mb-1.5 text-danger-foreground">
            <T>
              We couldn't verify delivery. Sending after the move could send this message twice.
            </T>
          </Text>
        ) : null}
        {retry && !sending && !draft.text ? (
          <View className="mb-1.5">
            <Text textRole="caption" className="text-foreground-muted">
              <T>Delivery is unconfirmed. Discarding the retry won't cancel the message.</T>
            </Text>
            <Pressable
              accessibilityRole="button"
              className="min-h-11 justify-center self-start active:opacity-70"
              onPress={() =>
                updateWorkstreamComposerDraft(
                  workstreamName,
                  { pendingSend: null, error: null },
                  retry.sendId,
                )
              }
            >
              <Text className="text-sm font-medium text-foreground">
                <T>Discard retry</T>
              </Text>
            </Pressable>
          </View>
        ) : null}
        {draft.error ? (
          <Text textRole="caption" className="mb-1.5 text-danger-foreground">
            {draft.error}
          </Text>
        ) : null}

        <View className="flex-row items-end gap-2 rounded-2xl border border-composer-border bg-composer-surface px-3 py-2">
          <TextInput
            value={draft.text}
            onChangeText={(value) => {
              if (props.machine) editWorkstreamComposerDraft(workstreamName, props.machine, value);
            }}
            placeholder={gt`Message this workstream…`}
            placeholderTextColor={colors["--color-foreground-muted"]}
            editable={availability.canOperate && !sending}
            multiline
            accessibilityLabel={gt`Message this workstream`}
            className="max-h-28 min-h-[24px] flex-1 text-base text-foreground"
            style={Platform.OS === "ios" ? { paddingTop: 2, paddingBottom: 2 } : undefined}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Send`}
            accessibilityState={{ disabled: !canSend }}
            disabled={!canSend}
            hitSlop={8}
            onPress={() => void handleSend()}
            className={cn(
              "size-8 items-center justify-center rounded-full",
              canSend ? "bg-primary active:opacity-70" : "bg-subtle",
            )}
          >
            {sending ? (
              <AppActivityIndicator size="small" colorClassName="accent-primary-foreground" />
            ) : (
              <SymbolView
                name="arrow.up"
                size={16}
                tintColorClassName={canSend ? "accent-primary-foreground" : "accent-icon-muted"}
              />
            )}
          </Pressable>
        </View>
      </View>
    </KeyboardStickyView>
  );
}
