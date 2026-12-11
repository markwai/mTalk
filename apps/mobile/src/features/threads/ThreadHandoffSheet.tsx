import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProjectId,
  ThreadHandoffAutoCloneOption,
  ThreadId,
} from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button } from "../../components/ui/Button";
import { MachineLoadBadgeContent, useMobileMachineLoad } from "../../mtalk/MachineLoadSummary";
import { useHandoffProject } from "./useHandoffProject";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { useEnvironmentQuery } from "../../state/query";
import { threadHandoffEnvironment } from "../../state/threadHandoff";
import { useAtomCommand } from "../../state/use-atom-command";
import { useQueuedThreadKeys } from "../../state/use-thread-outbox";

const TITLE = msg("Continue on another machine");

type HandoffTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

/**
 * The linked machines a thread can move to. Picking one starts the move and closes the sheet;
 * the thread's own notice shows how it goes.
 */
export function ThreadHandoffSheet({ route }: StaticScreenProps<HandoffTarget>) {
  const { environmentId, threadId } = route.params;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const targets = useEnvironmentQuery(
    threadHandoffEnvironment.options({ environmentId, input: { threadId } }),
  );
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const [picked, setPicked] = useState<EnvironmentId>();
  const [starting, setStarting] = useState<EnvironmentId | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A message in the outbox exists only on this device, and a moved thread refuses it.
  const outboxWaiting = useQueuedThreadKeys().has(scopedThreadKey(environmentId, threadId));
  const close = () => navigation.goBack();

  const choose = async (
    target: EnvironmentId,
    opts?: {
      readonly projectId?: ProjectId;
      readonly scratch?: boolean;
      readonly conversationOnly?: boolean;
      readonly autoClone?: boolean;
    },
  ) => {
    void Haptics.selectionAsync();
    setStarting(target);
    setError(null);
    const result = await start({
      environmentId,
      input: {
        threadId,
        environmentId: target,
        ...(opts?.projectId === undefined ? {} : { projectId: opts.projectId }),
        ...(opts?.scratch === true ? { scratch: true } : {}),
        ...(opts?.conversationOnly === true ? { conversationOnly: true } : {}),
        ...(opts?.autoClone === true ? { autoClone: true } : {}),
      },
    });
    setStarting(null);
    if (result._tag === "Success") {
      // Dismissed meanwhile, a plain goBack would pop the screen underneath instead.
      if (navigation.isFocused()) close();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(failure instanceof Error ? failure.message : gt`Could not move the thread.`);
  };

  const options = targets.data?.options ?? [];
  const transferKind = targets.data?.transferKind;
  const chosen = options.find((option) => option.environmentId === picked);
  const needsProject = chosen?.projectSelectionRequired === true && chosen.autoClone === undefined;
  const isConversationOnly =
    chosen?.conversationOnly === true ||
    transferKind === "non_git" ||
    transferKind === "unborn_git";
  const isScratchMove = transferKind === "scratch" || chosen?.targetScratch === true;
  const scratchNotice = chosen?.scratchNotice ?? targets.data?.scratchNotice;
  const project = useHandoffProject(
    { environmentId, threadId },
    picked,
    needsProject,
    starting !== null || outboxWaiting,
    chosen?.projectChoices,
    undefined,
    undefined,
    {
      conversationOnly: chosen?.conversationOnly === true,
      scratchChoiceAvailable: chosen?.scratchChoiceAvailable === true,
    },
  );
  const content = (
    <ScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      <Text className="pb-2 text-sm leading-normal text-foreground-secondary">
        {isConversationOnly ? (
          <T>
            Only the conversation moves. Files in this folder stay on this machine. This copy
            becomes read-only.
          </T>
        ) : isScratchMove ? (
          <T>
            The thread moves with its conversation and scratch files. This copy becomes read-only.
          </T>
        ) : (
          <T>
            The thread moves with its conversation and its code, including commits you have not
            pushed and uncommitted changes. This copy becomes read-only.
          </T>
        )}
      </Text>
      {scratchNotice === undefined ? null : (
        <Text className="pb-2 text-xs text-foreground-muted">{scratchNotice}</Text>
      )}
      {outboxWaiting ? (
        <Text accessibilityRole="alert" className="pt-2 text-sm text-danger-foreground">
          <T>A message is still waiting to send from this device. Send or discard it first.</T>
        </Text>
      ) : null}
      {targets.data === null ? (
        <Text className="pt-4 text-sm text-foreground-muted">
          {targets.error ?? gt`Asking linked machines…`}
        </Text>
      ) : options.length === 0 ? (
        <Text className="pt-4 text-sm text-foreground-muted">
          <T>This machine has no linked machines. Link one in Settings on desktop or web.</T>
        </Text>
      ) : (
        options.map((option) => (
          <HandoffOptionRow
            key={option.environmentId}
            option={option}
            starting={starting === option.environmentId}
            disabled={
              (option.reason !== null && !option.projectSelectionRequired) ||
              starting !== null ||
              outboxWaiting
            }
            onPress={() => {
              if (option.projectSelectionRequired && option.autoClone === undefined)
                setPicked(option.environmentId);
              else
                void choose(option.environmentId, {
                  ...(option.projectId === null ? {} : { projectId: option.projectId }),
                  ...(option.targetScratch === true ? { scratch: true } : {}),
                  ...(option.conversationOnly === true ? { conversationOnly: true } : {}),
                  ...(option.autoClone !== undefined ? { autoClone: true } : {}),
                });
            }}
          />
        ))
      )}
      {project.picker}
      {needsProject &&
      picked !== undefined &&
      (project.clone || project.projectId !== undefined || project.scratch) ? (
        <Button
          label={
            project.clone
              ? gt`Add project and move`
              : chosen?.conversationOnly === true
                ? gt`Move conversation`
                : gt`Move`
          }
          tone="primary"
          disabled={starting !== null || outboxWaiting}
          onPress={() => {
            if (project.clone) project.clone();
            else
              void choose(picked, {
                ...(project.projectId === undefined ? {} : { projectId: project.projectId }),
                ...(project.scratch ? { scratch: true } : {}),
                ...(chosen?.conversationOnly === true ? { conversationOnly: true } : {}),
              });
          }}
        />
      ) : null}
      {error === null ? null : (
        <Text accessibilityRole="alert" className="pt-3 text-sm text-danger-foreground">
          {error}
        </Text>
      )}
    </ScrollView>
  );

  if (Platform.OS === "ios") {
    return (
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader presentation="native" title={m(TITLE)} onClose={close} />
        {content}
      </View>
    );
  }

  return (
    <View collapsable={false} className="flex-1 bg-header">
      <NativeStackScreenOptions options={{ sheetCornerRadius: 28 }} />
      <AppBar sheet title={m(TITLE)} hideBottomBorder onBack={close} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}

function HandoffOptionRow({
  option,
  starting,
  disabled,
  onPress,
}: {
  readonly option: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly reason: string | null;
    readonly projectSelectionRequired?: boolean | undefined;
    readonly autoClone?: ThreadHandoffAutoCloneOption | undefined;
  };
  readonly starting: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const eligible = option.reason === null || option.projectSelectionRequired === true;
  const { load, summary } = useMobileMachineLoad(eligible ? option.environmentId : null);
  const title = starting ? gt`Moving to ${{ machine: option.label }}…` : option.label;
  let subtitle = option.reason;
  if (subtitle === null && option.autoClone !== undefined) {
    subtitle =
      option.autoClone.restoredArchived === true
        ? gt`Restores archived project`
        : gt`Clones to ${{ path: option.autoClone.displayPath }}`;
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[title, subtitle, summary].filter(Boolean).join(", ")}
      accessibilityState={{ disabled, busy: starting }}
      disabled={disabled}
      onPress={onPress}
      className="gap-1 border-b border-border py-3.5 active:opacity-70 disabled:opacity-50"
    >
      <Text className="text-base font-t3-bold text-foreground">{title}</Text>
      {subtitle === null ? null : <Text className="text-xs text-foreground-muted">{subtitle}</Text>}
      {summary ? <MachineLoadBadgeContent load={load} summary={summary} /> : null}
    </Pressable>
  );
}
