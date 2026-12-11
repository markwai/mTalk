import type { Workstream } from "@t3tools/client-runtime/mtalk/workstreams";
import type {
  EnvironmentId,
  ThreadId,
  WorkstreamSendReceipt,
  WorkstreamSendTarget,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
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
import { useWorkstreamSend } from "./operations";
import { useWorkstreamAvailability } from "./state";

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
  const sendWorkstreamMessage = useWorkstreamSend();
  const [text, setText] = useState("");
  const [target, setTarget] = useState<WorkstreamSendTarget>({ type: "auto" });
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pendingSendRef = useRef<{ key: string; sendId: string } | null>(null);

  const openMembers = props.workstream.threads.filter(
    (t) => !t.scheduled && !t.settledAt && t.environmentId === props.machine,
  );
  const activeTarget: WorkstreamSendTarget =
    target.type === "thread" && !openMembers.some((m) => m.threadId === target.threadId)
      ? { type: "auto" }
      : target;

  const targetLabel =
    activeTarget.type === "auto"
      ? gt`Auto`
      : activeTarget.type === "new"
        ? gt`New thread`
        : (openMembers.find((m) => m.threadId === activeTarget.threadId)?.title ?? gt`Thread`);

  const menuActions = [
    {
      id: "auto",
      title: gt`Auto`,
      state: activeTarget.type === "auto" ? ("on" as const) : ("off" as const),
    },
    {
      id: "new",
      title: gt`New thread`,
      state: activeTarget.type === "new" ? ("on" as const) : ("off" as const),
    },
    ...openMembers.map((m) => ({
      id: `thread:${m.threadId}`,
      title: m.title,
      state:
        activeTarget.type === "thread" && activeTarget.threadId === m.threadId
          ? ("on" as const)
          : ("off" as const),
    })),
  ];

  const canSend =
    !sending && availability.canOperate && props.machine !== null && text.trim().length > 0;

  const handleSend = async () => {
    const trimmed = text.trim();
    if (!trimmed || !props.machine || sending || !availability.canOperate) return;
    const key = JSON.stringify({ target: activeTarget, text: trimmed });
    const sendId = pendingSendRef.current?.key === key ? pendingSendRef.current.sendId : uuidv4();
    pendingSendRef.current = { key, sendId };
    setSending(true);
    setError(null);
    const result = await sendWorkstreamMessage({
      workstream: props.workstream,
      machine: props.machine,
      target: activeTarget,
      text: trimmed,
      sendId,
    });
    setSending(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    pendingSendRef.current = null;
    if (result.receipt.status === "refused") {
      setError(result.receipt.why || gt`Could not deliver message.`);
      return;
    }
    setText("");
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
                    : r.status === "answered"
                      ? gt`Answered`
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
              if (id === "auto") setTarget({ type: "auto" });
              else if (id === "new") setTarget({ type: "new" });
              else if (id.startsWith("thread:")) {
                setTarget({ type: "thread", threadId: id.slice("thread:".length) as ThreadId });
              }
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Send to ${{ target: targetLabel }}`}
              className="flex-row items-center gap-1 rounded-full bg-subtle px-2.5 py-1 active:opacity-70"
            >
              <Text textRole="caption" className="text-foreground-muted">
                {gt`Send to:`}
              </Text>
              <Text
                textRole="caption"
                numberOfLines={1}
                className="max-w-[180px] font-t3-medium text-foreground"
              >
                {targetLabel}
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

        {error ? (
          <Text textRole="caption" className="mb-1.5 text-danger-foreground">
            {error}
          </Text>
        ) : null}

        <View className="flex-row items-end gap-2 rounded-2xl border border-composer-border bg-composer-surface px-3 py-2">
          <TextInput
            value={text}
            onChangeText={(value) => {
              setText(value);
              if (error) setError(null);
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
