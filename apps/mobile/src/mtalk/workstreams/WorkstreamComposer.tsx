import { useAtomValue } from "@effect/atom-react";
import {
  destinationAvailable,
  threadKey,
  type Workstream,
} from "@t3tools/client-runtime/mtalk/workstreams";
import { EnvironmentId, ThreadId, type WorkstreamSendReceipt } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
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
import { uuidv4 } from "../../lib/uuid";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { environmentPresentations } from "../../state/presentation";
import { workstreamPendingSendKey } from "./logic";
import { useWorkstreamSend } from "./operations";
import {
  EMPTY_WORKSTREAM_COMPOSER_DRAFT,
  updateWorkstreamComposerDraft,
  useWorkstreamAvailability,
  useWorkstreams,
  workstreamComposerDraftsAtom,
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

  // Match server delivery.ts: snoozed and waiting threads refuse direct sends.
  const openMembers = props.workstream.threads.filter(
    (t) =>
      !t.scheduled && !t.settledAt && !t.snoozed && !t.waiting && t.environmentId === props.machine,
  );
  const remoteMembers = props.workstream.threads.filter(
    (t) => !t.scheduled && !t.settledAt && t.environmentId !== props.machine,
  );

  const activeTarget = draft.target;
  const { machineStatuses } = useWorkstreams();
  const machineStatus = props.machine ? machineStatuses.get(props.machine) : undefined;
  const available = destinationAvailable(
    activeTarget,
    props.machine,
    machineStatus,
    props.workstream.threads,
  );

  const selectedMember =
    activeTarget.type === "thread" && available
      ? openMembers.find((m) => m.threadId === activeTarget.threadId)
      : undefined;
  const targetLabel =
    activeTarget.type === "auto"
      ? gt`Auto`
      : activeTarget.type === "lead"
        ? gt`Ask lead`
        : activeTarget.type === "new"
          ? gt`New thread`
          : (selectedMember?.title ?? gt`Thread`);

  const menuActions = [
    ...(machineStatus?.mode
      ? [
          {
            id: "auto",
            title: gt`Auto · answer, route or start work`,
            state: activeTarget.type === "auto" ? ("on" as const) : ("off" as const),
          },
          {
            id: "lead",
            title: gt`Ask lead · answer only`,
            state: activeTarget.type === "lead" ? ("on" as const) : ("off" as const),
          },
        ]
      : []),
    {
      id: "new",
      title: gt`New thread`,
      state: activeTarget.type === "new" ? ("on" as const) : ("off" as const),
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

  const canSend =
    available &&
    !sending &&
    availability.canOperate &&
    props.machine !== null &&
    draft.text.trim().length > 0;

  const handleSend = async () => {
    const trimmed = draft.text.trim();
    const targetMachine = props.machine;
    if (!canSend || !targetMachine) return;
    const key = workstreamPendingSendKey({
      workstreamName,
      machine: targetMachine,
      target: activeTarget,
      text: trimmed,
    });
    const sendId = draft.pendingSend?.key === key ? draft.pendingSend.sendId : uuidv4();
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
    if (!result.ok) {
      updateWorkstreamComposerDraft(workstreamName, { error: result.error });
      return;
    }
    if (result.receipt.status === "refused") {
      updateWorkstreamComposerDraft(workstreamName, {
        pendingSend: null,
        error: result.receipt.why || gt`Could not deliver message.`,
      });
      return;
    }
    // Only clear text if the user hasn't typed something new for this workstream while sending.
    updateWorkstreamComposerDraft(workstreamName, (current) => ({
      ...current,
      pendingSend: null,
      error: null,
      text: current.text.trim() === trimmed ? "" : current.text,
    }));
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
            actions={menuActions}
            onPressAction={({ nativeEvent }) => {
              const id = nativeEvent.event;
              if (id === "lead") {
                updateWorkstreamComposerDraft(workstreamName, { target: { type: "lead" } });
              } else if (id === "auto") {
                updateWorkstreamComposerDraft(workstreamName, { target: { type: "auto" } });
              } else if (id === "new") {
                updateWorkstreamComposerDraft(workstreamName, { target: { type: "new" } });
              } else if (id.startsWith("thread:")) {
                const key = id.slice("thread:".length);
                const member = openMembers.find((m) => threadKey(m) === key);
                if (!member) return;
                updateWorkstreamComposerDraft(workstreamName, {
                  target: {
                    type: "thread",
                    environmentId: member.environmentId,
                    threadId: member.threadId,
                  },
                });
              } else if (id.startsWith("remote:")) {
                const [envId, threadId] = id.slice("remote:".length).split("\n");
                if (envId && threadId) {
                  props.onOpenThread({
                    environmentId: EnvironmentId.make(envId),
                    threadId: ThreadId.make(threadId),
                  });
                }
              }
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Send to: ${{ target: targetLabel }}`}
              hitSlop={4}
              className="min-h-[36px] flex-row items-center gap-1 rounded-full bg-subtle px-3 py-1.5 active:opacity-70"
            >
              <Text
                textRole="caption"
                numberOfLines={1}
                className="max-w-[240px] font-t3-medium text-foreground"
              >
                {gt`Send to: ${{ target: targetLabel }}`}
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
            {(activeTarget.type === "auto" || activeTarget.type === "lead") &&
            machineStatus &&
            !machineStatus.mode
              ? gt`Update this server to use Auto and Ask lead. You can choose a thread or start new work.`
              : activeTarget.type === "auto" && machineStatus?.mode
                ? gt`Auto needs an available organizer. Choose the lead, a thread or new work.`
                : gt`Destination unavailable. Choose another destination to send.`}
          </Text>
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
              updateWorkstreamComposerDraft(workstreamName, {
                text: value,
                ...(draft.error ? { error: null } : {}),
              });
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
