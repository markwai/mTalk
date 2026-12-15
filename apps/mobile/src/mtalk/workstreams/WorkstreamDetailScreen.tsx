import { useAtomValue } from "@effect/atom-react";
import { briefDigestsReady } from "@t3tools/client-runtime/mtalk/workstreamEngine";
import { workstreamGoal } from "@t3tools/client-runtime/mtalk/workstreamModel";
import {
  coveredActivity,
  prKey,
  prWaitDetails,
  reviewDraft,
  reviewDraftThread,
  sameActivity,
  threadKey,
  unattendedPrs,
  validWorkstreamName,
  type LaneMove,
  type Workstream,
} from "@t3tools/client-runtime/mtalk/workstreams";
import {
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
  type ThreadPullRequestLink,
  type WorkstreamThread,
} from "@t3tools/contracts";
import { searchableMessageSegments } from "@t3tools/shared/threadFindText";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { part, plural, useGT, useMessages } from "gt-react-native";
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
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentProjects, projectEnvironment } from "../../state/projects";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  createNewTaskDraft,
  getComposerDraftSnapshot,
  setComposerDraftText,
} from "../../state/use-composer-drafts";
import { resolveWorkstreamMainProjectId } from "./logic";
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
import {
  dismissWorkstreamUpdate,
  operableEnvironmentIdsAtom,
  updateWorkstreamStore,
  useWorkstreams,
  useWorkstreamWriteAccess,
} from "./state";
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
  const operableIds = useAtomValue(operableEnvironmentIdsAtom);
  const refreshBrief = useWorkstreamBriefRefresh();
  const renameWorkstream = useWorkstreamRename();
  const loadSends = useWorkstreamSends();
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  const settleThread = useAtomCommand(threadEnvironment.settle, { reportFailure: false });
  const unsettleThread = useAtomCommand(threadEnvironment.unsettle, { reportFailure: false });
  const [doneExpandedFor, setDoneExpandedFor] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [briefLoadingFor, setBriefLoadingFor] = useState<string | null>(null);
  const [retryingRename, setRetryingRename] = useState(false);
  const autoBriefAttemptedRef = useRef<string | null>(null);

  const name = props.route.params.name;
  const doneExpanded = doneExpandedFor === name;
  const briefLoading = briefLoadingFor === name;
  const workstream = data.workstreams.find((w) => w.name === name) ?? null;

  const connectedIds = [...data.environments.presentationById.entries()]
    .filter(([, p]) => p.connection.phase === "connected")
    .map(([id]) => id)
    .sort();
  const machine: EnvironmentId | null =
    workstream?.lead?.environmentId ?? data.organizer ?? operableIds[0] ?? connectedIds[0] ?? null;

  const leadShell = workstream?.lead
    ? data.shells.find(
        (s) =>
          s.environmentId === workstream.lead!.environmentId && s.id === workstream.lead!.threadId,
      )
    : null;
  const memberActivityKey = workstream
    ? `${leadShell?.updatedAt ?? ""}:${leadShell?.latestRun?.status ?? ""}|${workstream.threads
        .map((t) => `${threadKey(t)}:${t.updatedAt}:${t.messageCount}`)
        .join("|")}`
    : "";

  const workstreamName = workstream?.name ?? null;
  const workstreamSection = workstream?.section ?? null;

  const onLoadSends = useEffectEvent(
    (targetName: string, targetMachine: EnvironmentId, _activityKey: string) => {
      void loadSends(targetName, targetMachine);
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetch durable receipts when workstream identity, machine, or member activity changes
  useEffect(() => {
    if (workstreamName === null || !machine) return;
    onLoadSends(workstreamName, machine, memberActivityKey);
  }, [workstreamName, machine, memberActivityKey]);

  const onDisabledRedirect = useEffectEvent(() => {
    goBack();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- redirect away from deep-linked workstream pages when Workstreams is turned off
  useEffect(() => {
    if (!data.enabled) onDisabledRedirect();
  }, [data.enabled]);

  // Request a stale-only brief re-read when opening a workstream, matching web Brief.tsx.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opening a workstream schedules a stale-only brief read without a model call
  useEffect(() => {
    if (!data.enabled || workstreamName === null) return;
    updateWorkstreamStore((s) => {
      if ((s.briefRechecks.get(workstreamName)?.remaining ?? 0) > 0) return {};
      return {
        briefRechecks: new Map(s.briefRechecks).set(workstreamName, {
          remaining: 1,
          nextAt: 0,
          staleOnly: true,
        }),
      };
    });
  }, [data.enabled, workstreamName]);

  const brief = data.briefs[name] ?? null;
  const goal = workstreamGoal(data.goals, data.briefs, name);
  const organizerMissingBrief =
    data.organizer !== null && data.briefMissing.get(name) === data.organizer;
  const digestsReady = workstream
    ? briefDigestsReady(workstream.threads, data, connectedIds)
    : false;
  const canRefreshBrief =
    workstream !== null &&
    workstream.section !== "settled" &&
    data.organizer !== null &&
    data.organizerStatus?.state === "ready" &&
    (brief !== null || organizerMissingBrief) &&
    operableIds.includes(data.organizer);

  const onRequestInitialBrief = useEffectEvent((targetName: string) => {
    if (!workstream) return;
    setBriefLoadingFor(targetName);
    void refreshBrief(workstream, false).finally(() =>
      setBriefLoadingFor((current) => (current === targetName ? null : current)),
    );
  });

  // On-demand first brief once organizer confirmed none exists and bounded digests are ready.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- request an initial brief once when opening a workstream confirmed missing on the organizer
  useEffect(() => {
    if (
      workstreamName === null ||
      brief !== null ||
      !organizerMissingBrief ||
      !digestsReady ||
      data.organizer === null ||
      data.organizerStatus?.state !== "ready" ||
      workstreamSection === "settled" ||
      !operableIds.includes(data.organizer) ||
      autoBriefAttemptedRef.current === `${name}:${data.organizer}`
    ) {
      return;
    }
    autoBriefAttemptedRef.current = `${name}:${data.organizer}`;
    onRequestInitialBrief(name);
  }, [
    workstreamName,
    workstreamSection,
    brief,
    organizerMissingBrief,
    digestsReady,
    data.organizer,
    data.organizerStatus?.state,
    operableIds,
    name,
  ]);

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
    if (!t.automaticEligible || t.scheduled) return;
    const result = t.settledAt
      ? await unsettleThread({
          environmentId: t.environmentId,
          input: { threadId: t.threadId, reason: "user" },
        })
      : await settleThread({
          environmentId: t.environmentId,
          input: { threadId: t.threadId },
        });
    if (result._tag !== "Success") {
      Dialog.alert(
        t.settledAt ? gt`Could not reopen thread` : gt`Could not settle thread`,
        gt`Open the thread to check its status or Mac connection.`,
      );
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

  const showDraftConflict = () =>
    Dialog.alert(
      gt`Could not finish renaming`,
      gt`Both workstreams have unsent messages. Send or clear one before merging.`,
    );

  const handleRetryPendingRename = () => {
    const pending = data.pendingRename;
    if (!pending || retryingRename) return;
    setRetryingRename(true);
    void renameWorkstream(pending.threads, {
      from: pending.from,
      to: pending.to,
      merge: pending.merge,
      authority: pending.authority,
      operationId: pending.operationId,
    })
      .then((result) => {
        if (result.draftConflict) return showDraftConflict();
        if (!result.invalidName && result.missing.length === 0 && !result.recordError) {
          selectDetail({ name: "Workstream", params: { name: pending.to } });
        } else {
          Dialog.alert(
            gt`Could not finish renaming`,
            gt`Some threads or Macs still could not be reached. You can retry when they are online.`,
          );
        }
      })
      .finally(() => setRetryingRename(false));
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
        if (!validWorkstreamName(next)) {
          Dialog.alert(
            gt`Invalid workstream name`,
            gt`Use 1–60 characters, with no line breaks or / \\ ? # %. The names "-", "ungrouped", "." and ".." are reserved.`,
          );
          return;
        }
        const exists = data.workstreams.some((w) => w.name === next);
        const run = async () => {
          const allThreads = workstream.threads.filter((t) => !t.scheduled);
          const result = await renameWorkstream(allThreads, {
            from: name,
            to: next,
            merge: exists,
            authority: workstream.lead?.environmentId ?? data.organizer,
          });
          if (result.invalidName) return;
          if (result.draftConflict) return showDraftConflict();
          if (result.missing.length > 0 || result.recordError) {
            Dialog.alert(
              gt`Could not finish renaming`,
              gt`Some threads or Macs could not be reached. Use Retry rename when all Macs are online.`,
            );
            return;
          }
          selectDetail({ name: "Workstream", params: { name: next } });
        };
        if (exists) {
          Dialog.confirm({
            title: gt`Merge into "${{ name: next }}"?`,
            message: gt`All threads from "${{ from: name }}" will move into "${{ name: next }}". Move threads back by hand to undo.`,
            confirmText: gt`Merge`,
            onConfirm: () => void run(),
          });
        } else {
          void run();
        }
      },
    });
  };

  const openThreads = workstream
    ? workstream.threads.filter((t) => !t.scheduled && !t.settledAt)
    : [];
  const settleable = openThreads.filter((t) => t.automaticEligible && !t.working && !t.waiting);

  const handleSettleAll = () => {
    if (!settleable.length) return;
    Dialog.confirm({
      title: gt`${plural(
        { count: settleable.length },
        {
          one: part`Settle ${{ count: settleable.length }} thread?`,
          other: part`Settle ${{ count: settleable.length }} threads?`,
        },
      )}`,
      message: gt`Open PRs will stop being watched. Running threads, pending requests, queued messages and background work are skipped. Reopening does not restore watches.`,
      confirmText: gt`Settle idle threads`,
      onConfirm: () => {
        void (async () => {
          const failed: WorkstreamThread[] = [];
          for (const t of settleable) {
            const res = await settleThread({
              environmentId: t.environmentId,
              input: { threadId: t.threadId },
            });
            if (res._tag !== "Success") failed.push(t);
          }
          if (failed.length > 0) {
            Dialog.alert(
              gt`Some threads could not be settled`,
              failed.map((t) => t.title).join("\n"),
            );
          }
        })();
      },
    });
  };

  const handleNewThread = async (reviewLane?: Workstream["lanes"][number]) => {
    if (!workstream || operableIds.length === 0) return;
    const prompt = reviewLane?.pr ? reviewDraft(reviewLane.pr, "") : undefined;
    const openDraft = (environmentId: EnvironmentId, projectId: ProjectId) => {
      const draftId = createNewTaskDraft({
        environmentId,
        projectId,
        workstreamName: workstream.name,
      });
      if (prompt) setComposerDraftText(draftId, prompt);
      navigation.dispatch(
        StackActions.push("Thread", {
          draft: { draftId, environmentId, projectId },
        }),
      );
    };
    const operableSet = new Set(operableIds);
    const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
    // Prefer the workstream's main project on an operable Mac without checking out a member's branch/worktree.
    const candidateMachines = [
      ...(machine && operableSet.has(machine) ? [machine] : []),
      ...operableIds.filter((id) => id !== machine),
    ];
    for (const candidate of candidateMachines) {
      const mainProjectId = resolveWorkstreamMainProjectId({
        machine: candidate,
        workstream,
        reviewLane,
        shells: data.shells,
        projects,
      });
      if (mainProjectId !== null) {
        openDraft(candidate, mainProjectId);
        return;
      }
    }
    if (reviewLane) {
      Dialog.alert(
        gt`Could not open draft`,
        gt`The linked project is unavailable. Reconnect and try again.`,
      );
      return;
    }
    const targetMachine = candidateMachines[0];
    if (!targetMachine) return;
    let targetProject = projects.find((p) => p.environmentId === targetMachine && p.isScratch);
    if (!targetProject) {
      const opened = await openScratch({ environmentId: targetMachine, input: {} });
      if (opened._tag === "Success") targetProject = opened.value;
    }
    if (!targetProject) {
      Dialog.alert(
        gt`Could not open draft`,
        gt`Could not open a scratch project on the connected Mac. Try again.`,
      );
      return;
    }
    openDraft(targetMachine, targetProject.id);
  };

  const canRename =
    workstream !== null &&
    ((workstream.lead !== null && operableIds.includes(workstream.lead.environmentId)) ||
      workstream.threads.some((t) => !t.scheduled && t.automaticEligible));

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
                    onPress: () => void handleNewThread(),
                  },
                ]
              : []),
            ...(canRename
              ? [
                  {
                    id: "rename",
                    title: gt`Rename…`,
                    icon: "pencil",
                    onPress: handleRename,
                  },
                ]
              : []),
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
          ],
        },
      ]
    : [];

  const handleRefresh = () => {
    setRefreshing(true);
    const targetName = workstream?.name;
    const targetMachine = machine;
    void refreshWorkstreamReader()
      .then(() => (targetName && targetMachine ? loadSends(targetName, targetMachine) : undefined))
      .finally(() => setRefreshing(false));
  };

  const pendingRenameForHere =
    data.pendingRename !== null &&
    (data.pendingRename.from === name || data.pendingRename.to === name)
      ? data.pendingRename
      : null;

  if (!workstream) {
    return (
      <View className="flex-1 bg-screen">
        <AppBar title={name} onBackToList={goBack} />
        <View className="flex-1 items-center justify-center gap-4 px-8">
          {pendingRenameForHere ? (
            <View className="w-full gap-3 rounded-2xl border border-border bg-card p-4">
              <Text textRole="body" className="font-t3-bold text-foreground">
                {gt`Finish renaming to "${{ name: pendingRenameForHere.to }}"`}
              </Text>
              <Text textRole="footnote" className="text-foreground-muted">
                {gt`Threads moved, but saved workstream records did not finish updating.`}
              </Text>
              <View className="flex-row gap-2">
                <Button
                  label={gt`Retry rename`}
                  loading={retryingRename}
                  onPress={() => void handleRetryPendingRename()}
                />
                <Button
                  label={gt`Dismiss`}
                  tone="text"
                  disabled={retryingRename}
                  onPress={() => updateWorkstreamStore({ pendingRename: null })}
                />
              </View>
            </View>
          ) : !data.environments.isReady ? (
            <AppActivityIndicator size="large" />
          ) : (
            <EmptyState
              title={gt`Workstream not found`}
              detail={gt`It may have been renamed, settled, or its Mac may be offline.`}
              variant="plain"
            />
          )}
        </View>
      </View>
    );
  }

  const waits = workstream.inReview.map((l) => prWaitDetails(l.phase).waitingOn);
  const moveLabels: Record<LaneMove, string> = {
    you: gt`Your move`,
    agents: gt`Agents working`,
    reviewers: waits.every((reason) => reason === "checks")
      ? gt`Checks running`
      : waits.some((reason) => reason !== "reviewers")
        ? gt`In review`
        : gt`Waiting on reviewers`,
    parked: gt`Parked`,
    done: gt`Done`,
  };

  const currentActivity = coveredActivity(workstream.threads, workstream.prs, workstream.lanes);
  const briefChanged = brief !== null && !sameActivity(brief.activity, currentActivity);

  const returnedUpdates = workstream.threads.filter(
    (t) =>
      !t.scheduled &&
      !t.settledAt &&
      !t.snoozed &&
      !t.working &&
      (t.waiting || t.reply || t.failed || t.interrupted) &&
      !data.dismissedUpdates.has(`${threadKey(t)}:${t.updatedAt}`),
  );

  const unattended = unattendedPrs(workstream.threads, data.accounts);
  const receipts = data.sendsByWorkstream[name] ?? [];

  const machineLabel = (id: EnvironmentId) =>
    data.environments.presentationById.get(id)?.entry.target.label ?? id;

  const threadSubtitle = gt`${plural(
    { count: workstream.threads.length },
    {
      one: part`${{ count: workstream.threads.length }} thread`,
      other: part`${{ count: workstream.threads.length }} threads`,
    },
  )}`;

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={workstream.name}
        subtitle={threadSubtitle}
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
        {/* Partial rename retry banner */}
        {pendingRenameForHere ? (
          <View className="gap-2 rounded-2xl border border-border bg-card p-3.5">
            <Text textRole="footnote" className="font-t3-bold text-danger-foreground">
              {gt`Couldn't finish renaming to "${{ name: pendingRenameForHere.to }}".`}
            </Text>
            <View className="flex-row gap-2">
              <Button
                label={gt`Retry rename`}
                size="compact"
                tone="secondary"
                loading={retryingRename}
                onPress={() => void handleRetryPendingRename()}
              />
              <Button
                label={gt`Dismiss`}
                size="compact"
                tone="text"
                disabled={retryingRename}
                onPress={() => updateWorkstreamStore({ pendingRename: null })}
              />
            </View>
          </View>
        ) : null}

        {/* Goal & Brief */}
        <View className="gap-2 rounded-2xl border border-border bg-card p-4">
          <View className="flex-row items-start justify-between gap-2">
            <Text textRole="body" className="min-w-0 flex-1 font-t3-bold text-foreground">
              {goal ?? gt`No goal summary yet.`}
            </Text>
            {canRefreshBrief ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={data.briefErrors[name] ? gt`Retry brief` : gt`Refresh brief`}
                disabled={briefLoading}
                onPress={() => {
                  const targetName = workstream.name;
                  setBriefLoadingFor(targetName);
                  void refreshBrief(workstream, true).finally(() =>
                    setBriefLoadingFor((current) => (current === targetName ? null : current)),
                  );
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
                  {data.briefErrors[name] ? gt`Retry` : gt`Refresh`}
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
          ) : null}
          {data.briefErrors[name] ? (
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
                    {!t.working && !t.waiting && t.automaticEligible ? (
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
                      onPress={() => dismissWorkstreamUpdate(`${threadKey(t)}:${t.updatedAt}`)}
                    />
                  </View>
                </View>
              );
            })}
          </View>
        ) : null}

        {/* Unattended PR banner */}
        {unattended.length > 0 ? (
          <View className="flex-row items-center justify-between gap-3 rounded-2xl border border-border bg-card px-3.5 py-3">
            <View className="min-w-0 flex-1">
              <Text textRole="footnote" className="font-t3-medium text-foreground">
                {gt`${plural(
                  { count: unattended.length },
                  {
                    one: part`${{ count: unattended.length }} open PR waiting with no active agent`,
                    other: part`${{ count: unattended.length }} open PRs waiting with no active agent`,
                  },
                )}`}
              </Text>
              <Text textRole="caption" className="text-foreground-muted">
                {gt`Open the PR to review its checks and comments.`}
              </Text>
            </View>
            <Button
              label={gt`Open PR`}
              size="compact"
              tone="secondary"
              onPress={() => {
                const first = unattended[0]!;
                const firstKey = prKey(first);
                const thread = workstream.threads.find((t) =>
                  t.pullRequests.some((p) => prKey(p) === firstKey),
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
                  onPress={() => setDoneExpandedFor(doneExpanded ? null : name)}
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
                    const stage = [
                      gt`Explore`,
                      gt`Plan`,
                      gt`Build`,
                      gt`Review`,
                      gt`Ready`,
                      gt`Follow-ups`,
                    ][lane.step];
                    const stepText = nextStepLabel(lane, gt, messages, data.now);
                    const pr = lane.pr;
                    const reviewer =
                      pr && lane.nextStep.kind === "follow-up" && canWrite
                        ? reviewDraftThread(pr, lane.linkedThreads)
                        : null;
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
                              const first = lane.threads[0] ?? lane.linkedThreads[0];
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
                        ) : null}
                        <Text textRole="caption" className="font-t3-medium text-foreground-muted">
                          {stage}
                          {stepText && stepText !== prStatusText ? ` · ${stepText}` : ""}
                        </Text>
                        {pr && lane.nextStep.kind === "follow-up" && canWrite ? (
                          <View className="gap-1">
                            <Pressable
                              accessibilityRole="button"
                              className="rounded-xl bg-subtle p-3"
                              onPress={() => {
                                if (!reviewer || !operableIds.includes(reviewer.environmentId)) {
                                  void handleNewThread(lane);
                                  return;
                                }
                                const key = scopedThreadKey(
                                  reviewer.environmentId,
                                  reviewer.threadId,
                                );
                                setComposerDraftText(
                                  key,
                                  reviewDraft(pr, getComposerDraftSnapshot(key).text),
                                );
                                pushThread(reviewer);
                              }}
                            >
                              <Text
                                textRole="footnote"
                                className="text-foreground"
                              >{gt`Draft review request`}</Text>
                            </Pressable>
                            <Text
                              textRole="caption"
                              className="text-foreground-muted"
                            >{gt`Only fills a draft. Nothing is sent or changed on the PR.`}</Text>
                          </View>
                        ) : null}

                        {lane.threads.map((t) => {
                          const canMutateThread = !t.scheduled && t.automaticEligible;
                          return (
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
                              {canMutateThread ? (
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
                          );
                        })}
                      </View>
                    );
                  })
                : null}
            </View>
          );
        })}
      </ScreenScrollView>

      <WorkstreamComposer
        key={workstream.name}
        workstream={workstream}
        machine={machine}
        receipts={receipts}
        onOpenThread={pushThread}
      />
    </View>
  );
}
