import { workstreamGoal } from "@t3tools/client-runtime/mtalk/workstreamModel";
import {
  coveredActivity,
  threadKey,
  unattendedPrs,
  type LaneMove,
} from "@t3tools/client-runtime/mtalk/workstreams";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ThreadId,
  type ThreadPullRequestLink,
  type WorkstreamThread,
} from "@t3tools/contracts";
import { searchableMessageSegments } from "@t3tools/shared/threadFindText";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Platform, Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { Menu } from "../../components/ui/Menu";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useWorkspaceBackNavigation } from "../../features/layout/workspace/useAndroidWorkspaceNavigation";
import { useSelectWorkspaceDetail } from "../../features/layout/workspace/useSelectWorkspaceDetail";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { relativeTime } from "../../lib/time";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentSession, sessionHasScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { getComposerDraftSnapshot, setComposerDraftText } from "../../state/use-composer-drafts";
import { useWorkstreamBriefRefresh, useWorkstreamRename, useWorkstreamSends } from "./operations";
import {
  moveTone,
  nextStepLabel,
  reviewLabel,
  reviewStatusLabel,
  reviewStatusStale,
  threadStateLabel,
} from "./reviewCopy";
import { WorkstreamToneDot } from "./WorkstreamToneDot";
import { updateWorkstreamStore, useWorkstreams, useWorkstreamWriteAccess } from "./state";
import { WorkstreamComposer } from "./WorkstreamComposer";
import { refreshWorkstreamReader } from "./WorkstreamReader";

export type WorkstreamDetailProps = StaticScreenProps<{ readonly name: string }>;

const MOVE_ORDER: readonly LaneMove[] = ["you", "agents", "reviewers", "parked", "done"];

export function WorkstreamDetailScreen(props: WorkstreamDetailProps) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const goBack = useWorkspaceBackNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const data = useWorkstreams();
  const canWrite = useWorkstreamWriteAccess();
  const refreshBrief = useWorkstreamBriefRefresh();
  const renameWorkstream = useWorkstreamRename();
  const settleThread = useAtomCommand(threadEnvironment.settle, { reportFailure: false });
  const unsettleThread = useAtomCommand(threadEnvironment.unsettle, { reportFailure: false });
  const [doneExpanded, setDoneExpanded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [briefLoading, setBriefLoading] = useState(false);
  const autoBriefAttemptedRef = useRef<string | null>(null);

  const name = props.route.params.name;
  const workstream = data.workstreams.find((w) => w.name === name) ?? null;

  const connectedIds = [...data.environments.presentationById.entries()]
    .filter(([, p]) => p.connection.phase === "connected")
    .map(([id]) => id);
  const operableIds = connectedIds.filter((id) =>
    sessionHasScope(
      appAtomRegistry.get(environmentSession.sessionStateAtom(id)),
      AuthOrchestrationOperateScope,
    ),
  );
  const machine: EnvironmentId | null =
    workstream?.lead?.environmentId ??
    data.organizer ??
    [...operableIds].sort()[0] ??
    [...connectedIds].sort()[0] ??
    null;

  const loadSends = useWorkstreamSends(workstream);
  const onLoadSends = useEffectEvent((targetMachine: EnvironmentId) => {
    void loadSends(targetMachine);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetch delivery receipts for this workstream on mount or machine change
  useEffect(() => {
    if (!workstream || !machine) return;
    onLoadSends(machine);
  }, [workstream, machine]);

  const brief = data.briefs[name] ?? null;
  const goal = workstreamGoal(data.goals, data.briefs, name);
  const onRequestInitialBrief = useEffectEvent(() => {
    if (!workstream) return;
    setBriefLoading(true);
    void refreshBrief(workstream, false).finally(() => setBriefLoading(false));
  });

  // On-demand first brief when opening a workstream with no brief yet and an organizer is ready.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- request an initial brief once when opening a workstream that has none on the organizer
  useEffect(() => {
    if (
      !workstream ||
      brief !== null ||
      data.organizer === null ||
      data.organizerStatus?.state !== "ready" ||
      workstream.section === "settled" ||
      autoBriefAttemptedRef.current === `${name}:${data.organizer}`
    ) {
      return;
    }
    autoBriefAttemptedRef.current = `${name}:${data.organizer}`;
    onRequestInitialBrief();
  }, [workstream, brief, data.organizer, data.organizerStatus?.state, name]);

  const pushThread = (ref: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }) => {
    navigation.dispatch(
      StackActions.push("Thread", {
        environmentId: String(ref.environmentId),
        threadId: String(ref.threadId),
      }),
    );
  };

  const pushPullRequest = (thread: WorkstreamThread, pr: ThreadPullRequestLink) => {
    const shell = data.shells.find(
      (s) => s.environmentId === thread.environmentId && s.id === thread.threadId,
    );
    if (!shell) {
      pushThread(thread);
      return;
    }
    navigation.dispatch(
      StackActions.push("PullRequest", {
        environmentId: String(thread.environmentId),
        projectId: String(shell.projectId),
        repository: pr.repository,
        number: pr.number,
        ...(pr.host ? { host: pr.host } : {}),
      }),
    );
  };

  const handleSettleThread = async (t: WorkstreamThread) => {
    if (t.settledAt) {
      await unsettleThread({
        environmentId: t.environmentId,
        input: { threadId: t.threadId, reason: "user" },
      });
    } else {
      await settleThread({
        environmentId: t.environmentId,
        input: { threadId: t.threadId },
      });
    }
  };

  const openOrganize = (threads: readonly WorkstreamThread[]) => {
    navigation.navigate("WorkstreamOrganize", {
      threads: threads.map((t) => ({
        environmentId: String(t.environmentId),
        threadId: String(t.threadId),
      })),
      currentName: name,
    });
  };

  const handleRename = () => {
    if (!workstream) return;
    Dialog.prompt({
      title: gt`Rename workstream`,
      message: gt`Using an existing name merges both workstreams.`,
      placeholder: gt`Workstream name`,
      initialValue: name,
      confirmText: gt`Rename`,
      onConfirm: (nextRaw) => {
        const next = nextRaw.trim();
        if (!next || next === name) return;
        const exists = data.workstreams.some((w) => w.name === next);
        const run = async () => {
          const allThreads = workstream.threads.filter((t) => !t.scheduled);
          const result = await renameWorkstream(allThreads, {
            from: name,
            to: next,
            merge: exists,
          });
          if (result.missing.length > 0 || result.recordError) {
            Dialog.alert(
              gt`Could not rename`,
              gt`Some threads or machines could not be reached. Try again when all machines are online.`,
            );
            return;
          }
          selectDetail({ name: "Workstream", params: { name: next } });
        };
        if (exists) {
          Dialog.confirm({
            title: gt`Merge into "${{ name: next }}"?`,
            message: gt`All threads from "${{ from: name }}" will move into "${{ name: next }}".`,
            confirmText: gt`Merge`,
            onConfirm: () => void run(),
          });
        } else {
          void run();
        }
      },
    });
  };

  const settleable = workstream
    ? workstream.threads.filter((t) => !t.scheduled && !t.settledAt && !t.working && !t.waiting)
    : [];

  const handleSettleAll = () => {
    if (!settleable.length) return;
    Dialog.confirm({
      title: gt`Settle ${{ count: settleable.length }} threads?`,
      message: gt`Active threads waiting or working will stay open.`,
      confirmText: gt`Settle all`,
      onConfirm: () => {
        void Promise.all(
          settleable.map((t) =>
            settleThread({
              environmentId: t.environmentId,
              input: { threadId: t.threadId },
            }),
          ),
        );
      },
    });
  };

  const handleNewThread = () => {
    const targetMachine = machine;
    if (!targetMachine) return;
    const latestShell = workstream?.threads
      .filter((t) => !t.scheduled && t.environmentId === targetMachine)
      .map((t) =>
        data.shells.find((s) => s.environmentId === t.environmentId && s.id === t.threadId),
      )
      .find((s) => s !== undefined);
    if (!latestShell) return;
    navigation.dispatch(
      StackActions.push("Thread", {
        draft: {
          requestId: uuidv4(),
          environmentId: String(latestShell.environmentId),
          projectId: String(latestShell.projectId),
          branch: latestShell.branch,
          worktreePath: latestShell.worktreePath,
        },
      }),
    );
  };

  const headerMenus: AppBarMenu[] = workstream
    ? [
        {
          title: gt`Workstream actions`,
          icon: "ellipsis.circle",
          items: [
            ...(workstream.lead
              ? [
                  {
                    id: "open-lead",
                    title: gt`Open lead thread`,
                    icon: "bubble.left.and.bubble.right",
                    onPress: () => pushThread(workstream.lead!),
                  },
                ]
              : []),
            ...(canWrite
              ? [
                  {
                    id: "new-thread",
                    title: gt`New thread`,
                    icon: "square.and.pencil",
                    onPress: handleNewThread,
                  },
                  {
                    id: "rename",
                    title: gt`Rename…`,
                    icon: "pencil",
                    onPress: handleRename,
                  },
                  ...(settleable.length > 0
                    ? [
                        {
                          id: "settle-all",
                          title: gt`Settle all (${{ count: settleable.length }})`,
                          icon: "checkmark.circle",
                          onPress: handleSettleAll,
                        },
                      ]
                    : []),
                ]
              : []),
          ],
        },
      ]
    : [];

  const handleRefresh = async () => {
    setRefreshing(true);
    await refreshWorkstreamReader();
    if (workstream && machine) await loadSends(machine);
    setRefreshing(false);
  };

  if (!workstream) {
    return (
      <View className="flex-1 bg-screen">
        <AppBar title={name} onBackToList={goBack} />
        <View className="flex-1 items-center justify-center px-8">
          <EmptyState
            title={gt`Workstream not found`}
            detail={gt`It may have been renamed, settled, or its Mac may be offline.`}
            variant="plain"
          />
        </View>
      </View>
    );
  }

  const moveLabels: Record<LaneMove, string> = {
    you: gt`Your move`,
    agents: gt`Agents working`,
    reviewers: gt`Waiting on reviewers`,
    parked: gt`Parked`,
    done: gt`Done`,
  };

  const prs = workstream.threads.flatMap((t) => t.pullRequests);
  const briefChanged =
    brief !== null &&
    JSON.stringify(brief.activity) !==
      JSON.stringify(coveredActivity(workstream.threads, prs, workstream.lanes));

  const returnedUpdates = workstream.threads.filter(
    (t) =>
      !t.scheduled &&
      !t.settledAt &&
      !t.snoozed &&
      (t.waiting || t.reply || t.failed || t.interrupted) &&
      !data.dismissedUpdates.has(`${threadKey(t)}:${t.latestMessageId}`),
  );

  const unattended = unattendedPrs(workstream.threads, data.accounts);
  const receipts = data.sendsByWorkstream[name] ?? [];

  const machineLabel = (id: EnvironmentId) =>
    data.environments.presentationById.get(id)?.entry.target.label ?? id;

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={workstream.name}
        subtitle={gt`${{ count: workstream.threads.length }} threads`}
        onBackToList={goBack}
        menus={headerMenus}
      />

      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-4 px-4 pt-3 pb-6"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void handleRefresh()}
            progressViewOffset={Platform.OS === "ios" ? 60 : undefined}
          />
        }
      >
        {/* Goal & Brief */}
        <View className="gap-2 rounded-2xl border border-border bg-card p-4">
          <View className="flex-row items-start justify-between gap-2">
            <Text textRole="body" className="min-w-0 flex-1 font-t3-bold text-foreground">
              {goal ?? gt`No goal summary yet.`}
            </Text>
            {data.organizer && data.organizerStatus?.state === "ready" ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Refresh brief`}
                disabled={briefLoading}
                onPress={() => {
                  setBriefLoading(true);
                  void refreshBrief(workstream, true).finally(() => setBriefLoading(false));
                }}
                className="min-h-[44px] flex-row items-center gap-1 rounded-full bg-subtle px-3 py-2 active:opacity-70"
              >
                {briefLoading ? (
                  <AppActivityIndicator size="small" />
                ) : (
                  <SymbolView
                    name="arrow.clockwise"
                    size={12}
                    tintColorClassName="accent-icon-muted"
                  />
                )}
                <Text textRole="caption" className="text-foreground-muted">
                  {gt`Refresh`}
                </Text>
              </Pressable>
            ) : null}
          </View>
          {brief?.nextStep ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {gt`Then: ${{ step: brief.nextStep }}`}
            </Text>
          ) : null}
          {brief ? (
            <View className="flex-row flex-wrap items-center gap-2">
              <Text textRole="caption" className="text-foreground-muted">
                {`${brief.model} · ${relativeTime(new Date(brief.writtenAt).toISOString(), data.now, messages)}`}
              </Text>
              {briefChanged ? (
                <Text textRole="caption" className="text-warning-foreground">
                  {gt`Updated since brief`}
                </Text>
              ) : null}
            </View>
          ) : data.briefErrors[name] ? (
            <Text textRole="caption" className="text-danger-foreground">
              {gt`Could not refresh brief.`}
            </Text>
          ) : null}
        </View>

        {/* Returned updates */}
        {returnedUpdates.length > 0 ? (
          <View className="gap-2">
            <Text
              textRole="caption"
              className="px-1 font-t3-bold uppercase tracking-wider text-foreground-muted"
            >
              {gt`Updates (${{ count: returnedUpdates.length }})`}
            </Text>
            {returnedUpdates.map((t) => {
              const digest = data.digests.find((d) => threadKey(d) === threadKey(t));
              const excerpt = digest?.lastAssistant
                ? searchableMessageSegments({
                    role: "assistant",
                    text: digest.lastAssistant,
                    streaming: false,
                  })?.join(" ")
                : null;
              const suggestions =
                t.reply && brief
                  ? (brief.replies
                      .find((r) => threadKey(r) === threadKey(t))
                      ?.suggestions.slice(0, 3) ?? [])
                  : [];
              const statusNote = t.waiting
                ? gt`Needs your answer or approval`
                : t.failed || t.interrupted
                  ? gt`Stopped mid-run`
                  : gt`Finished and waiting for your reply`;
              return (
                <View
                  key={threadKey(t)}
                  className="gap-2 rounded-2xl border border-border bg-card p-3.5"
                >
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => pushThread(t)}
                    className="gap-0.5 active:opacity-70"
                  >
                    <Text textRole="body" className="font-t3-bold text-foreground">
                      {t.title}
                    </Text>
                    <Text textRole="caption" className="text-warning-foreground">
                      {statusNote}
                    </Text>
                  </Pressable>
                  {excerpt ? (
                    <Text
                      textRole="footnote"
                      numberOfLines={3}
                      className="border-l-2 border-border pl-2.5 text-foreground-muted"
                    >
                      {excerpt}
                    </Text>
                  ) : null}
                  {suggestions.length > 0 ? (
                    <View className="flex-row flex-wrap gap-1.5">
                      {suggestions.map((suggestion) => (
                        <Pressable
                          key={suggestion}
                          accessibilityRole="button"
                          onPress={() => {
                            const draftKey = scopedThreadKey(t.environmentId, t.threadId);
                            const prior = getComposerDraftSnapshot(draftKey).text;
                            setComposerDraftText(
                              draftKey,
                              prior.trim() ? `${prior}\n\n${suggestion}` : suggestion,
                            );
                            pushThread(t);
                          }}
                          className="rounded-xl border border-border bg-subtle px-2.5 py-1.5 active:opacity-70"
                        >
                          <Text textRole="caption" className="text-foreground">
                            {suggestion}
                          </Text>
                        </Pressable>
                      ))}
                    </View>
                  ) : null}
                  <View className="flex-row flex-wrap items-center gap-2 pt-0.5">
                    <Button
                      label={t.waiting ? gt`Open` : gt`Reply`}
                      size="compact"
                      tone="secondary"
                      onPress={() => pushThread(t)}
                    />
                    {!t.working && !t.waiting && canWrite ? (
                      <Button
                        label={gt`Settle`}
                        size="compact"
                        tone="text"
                        onPress={() => void handleSettleThread(t)}
                      />
                    ) : null}
                    <Button
                      label={gt`Dismiss`}
                      size="compact"
                      tone="text"
                      onPress={() => {
                        updateWorkstreamStore((st) => ({
                          dismissedUpdates: new Set(st.dismissedUpdates).add(
                            `${threadKey(t)}:${t.latestMessageId}`,
                          ),
                        }));
                      }}
                    />
                  </View>
                </View>
              );
            })}
          </View>
        ) : null}

        {/* Unattended PR babysit banner */}
        {unattended.length > 0 && canWrite ? (
          <View className="flex-row items-center justify-between gap-3 rounded-2xl border border-border bg-card px-3.5 py-3">
            <View className="min-w-0 flex-1">
              <Text textRole="footnote" className="font-t3-medium text-foreground">
                {gt`${{ count: unattended.length }} open PR waiting with no active agent`}
              </Text>
              <Text textRole="caption" className="text-foreground-muted">
                {gt`Open its thread to start babysit.`}
              </Text>
            </View>
            <Button
              label={gt`Open PR`}
              size="compact"
              tone="secondary"
              onPress={() => {
                const first = unattended[0]!;
                const thread = workstream.threads.find((t) =>
                  t.pullRequests.some(
                    (p) =>
                      p.number === first.number &&
                      p.repository.toLowerCase() === first.repository.toLowerCase(),
                  ),
                );
                if (thread) pushPullRequest(thread, first);
              }}
            />
          </View>
        ) : null}

        {/* Lanes grouped by whose move */}
        {MOVE_ORDER.map((move) => {
          const lanes = workstream.lanes.filter((l) => l.move === move);
          if (lanes.length === 0) return null;
          const isDone = move === "done";
          return (
            <View key={move} className="gap-2">
              {isDone ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: doneExpanded }}
                  onPress={() => setDoneExpanded((v) => !v)}
                  className="min-h-[44px] flex-row items-center justify-between px-1 py-1 active:opacity-70"
                >
                  <View className="flex-row items-center gap-1.5">
                    <SymbolView
                      name={doneExpanded ? "chevron.down" : "chevron.right"}
                      size={11}
                      tintColorClassName="accent-icon-muted"
                    />
                    <Text
                      textRole="caption"
                      className="font-t3-bold uppercase tracking-wider text-foreground-muted"
                    >
                      {moveLabels[move]}
                    </Text>
                  </View>
                  <Text textRole="caption" className="text-foreground-muted">
                    {lanes.length}
                  </Text>
                </Pressable>
              ) : (
                <View className="flex-row items-center gap-2 px-1">
                  <WorkstreamToneDot tone={moveTone[move]} size={8} />
                  <Text
                    textRole="caption"
                    className="font-t3-bold uppercase tracking-wider text-foreground-muted"
                  >
                    {moveLabels[move]}
                  </Text>
                  <Text textRole="caption" className="text-foreground-muted">
                    {lanes.length}
                  </Text>
                </View>
              )}

              {!isDone || doneExpanded
                ? lanes.map((lane) => {
                    const stepText = nextStepLabel(lane, gt, messages, data.now);
                    const prStatusText = lane.pr
                      ? lane.status
                        ? reviewStatusLabel(lane.status, gt, messages, data.now)
                        : lane.phase
                          ? reviewLabel(lane.phase, gt)
                          : !lane.pr.snapshot
                            ? gt`Not loaded yet`
                            : null
                      : null;
                    const stale = lane.status != null && reviewStatusStale(lane.status, data.now);
                    return (
                      <View
                        key={lane.key}
                        className="gap-2 rounded-2xl border border-border bg-card p-3.5"
                      >
                        {lane.pr ? (
                          <Pressable
                            accessibilityRole="button"
                            onPress={() => {
                              const first = lane.threads[0];
                              if (first && lane.pr) pushPullRequest(first, lane.pr);
                            }}
                            className="gap-0.5 active:opacity-70"
                          >
                            <View className="flex-row items-center justify-between gap-2">
                              <Text
                                textRole="body"
                                numberOfLines={2}
                                className="min-w-0 flex-1 font-t3-bold text-foreground"
                              >
                                {`#${lane.pr.number} ${lane.title}`}
                              </Text>
                              <SymbolView
                                name="chevron.right"
                                size={12}
                                tintColorClassName="accent-icon-muted"
                              />
                            </View>
                            {prStatusText ? (
                              <Text
                                textRole="caption"
                                className={
                                  stale ? "text-warning-foreground" : "text-foreground-muted"
                                }
                              >
                                {prStatusText}
                              </Text>
                            ) : null}
                          </Pressable>
                        ) : (
                          <Text textRole="caption" className="font-t3-medium text-foreground-muted">
                            {stepText}
                          </Text>
                        )}

                        {lane.threads.map((t) => (
                          <View
                            key={threadKey(t)}
                            className="flex-row items-center gap-2 border-t border-border/50 pt-2"
                          >
                            <Pressable
                              accessibilityRole="button"
                              onPress={() => pushThread(t)}
                              className="min-w-0 flex-1 flex-row items-start gap-2 active:opacity-70"
                            >
                              <View className="mt-1.5">
                                <WorkstreamToneDot
                                  size={8}
                                  tone={
                                    t.settledAt
                                      ? "done"
                                      : t.failed || t.interrupted
                                        ? "blocked"
                                        : t.waiting || t.reply
                                          ? "you"
                                          : t.working
                                            ? "moving"
                                            : "idle"
                                  }
                                />
                              </View>
                              <View className="min-w-0 flex-1">
                                <Text
                                  textRole="footnote"
                                  numberOfLines={2}
                                  className="font-t3-medium text-foreground"
                                >
                                  {t.title}
                                </Text>
                                <Text textRole="caption" className="text-foreground-muted">
                                  {`${machineLabel(t.environmentId)} · ${threadStateLabel(t, gt)} · ${relativeTime(t.updatedAt, data.now, messages)}`}
                                </Text>
                              </View>
                            </Pressable>
                            {canWrite ? (
                              <Menu
                                actions={[
                                  {
                                    id: "open",
                                    title: gt`Open thread`,
                                  },
                                  {
                                    id: "move",
                                    title: gt`Move workstream…`,
                                  },
                                  ...(!t.working && !t.waiting
                                    ? [
                                        {
                                          id: "settle",
                                          title: t.settledAt ? gt`Reopen` : gt`Settle`,
                                        },
                                      ]
                                    : []),
                                ]}
                                onPressAction={({ nativeEvent }) => {
                                  if (nativeEvent.event === "open") pushThread(t);
                                  else if (nativeEvent.event === "move") openOrganize([t]);
                                  else if (nativeEvent.event === "settle") {
                                    void handleSettleThread(t);
                                  }
                                }}
                              >
                                <Pressable
                                  accessibilityRole="button"
                                  accessibilityLabel={gt`Thread actions`}
                                  hitSlop={8}
                                  className="p-1.5 active:opacity-70"
                                >
                                  <SymbolView
                                    name="ellipsis"
                                    size={15}
                                    tintColorClassName="accent-icon-muted"
                                  />
                                </Pressable>
                              </Menu>
                            ) : null}
                          </View>
                        ))}
                      </View>
                    );
                  })
                : null}
            </View>
          );
        })}
      </ScreenScrollView>

      <WorkstreamComposer
        workstream={workstream}
        machine={machine}
        receipts={receipts}
        onOpenThread={pushThread}
      />
    </View>
  );
}
