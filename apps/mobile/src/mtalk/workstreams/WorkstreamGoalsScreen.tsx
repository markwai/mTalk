import { useAtomValue } from "@effect/atom-react";
import type { GoalNode, Workstream } from "@t3tools/client-runtime/mtalk/workstreams";
import type { WorkstreamThread } from "@t3tools/contracts";
import { OrganizerSettings } from "./OrganizerSettings";
import { StackActions, useIsFocused, useNavigation } from "@react-navigation/native";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { AppState, Platform, Pressable, View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useWorkspaceBackNavigation } from "../../features/layout/workspace/useAndroidWorkspaceNavigation";
import { relativeTime } from "../../lib/time";
import { appAtomRegistry } from "../../state/atom-registry";
import { BuildWorkstreamCard } from "./BuildWorkstreamCard";
import { buildGoalMapData } from "./logic";
import {
  syncWorkstreamGoals,
  useWorkstreamMoves,
  useWorkstreamSuggestionSettle,
} from "./operations";
import { threadStateLabel } from "./reviewCopy";
import {
  operableEnvironmentIdsAtom,
  useWorkstreams,
  workstreamGoalZoomAtom,
  type WorkstreamGoalZoom,
} from "./state";
import { refreshWorkstreamReader } from "./WorkstreamReader";
import { WorkstreamToneDot } from "./WorkstreamToneDot";

// A goal opens when the zoom reaches the level below it.
const OPENS_AT = { workstream: 2, suggested: 2, thread: 3, subagent: 3 } as const;

interface GoalRowContext {
  readonly depth: WorkstreamGoalZoom;
  readonly toggled: ReadonlyMap<string, boolean>;
  readonly toggle: (key: string, open: boolean) => void;
  readonly machineLabel: (thread: WorkstreamThread) => string;
  readonly nextStep: (name: string) => string | undefined;
  readonly now: number;
  readonly canSettleSuggestions: boolean;
  readonly onOpenWorkstream: (name: string) => void;
  readonly onOpenThread: (thread: WorkstreamThread) => void;
  readonly onEditSuggestion: (
    suggestion: NonNullable<GoalNode["suggestion"]>,
    threads: readonly WorkstreamThread[],
  ) => void;
}

function workstreamTallySummary(w: Workstream, gt: ReturnType<typeof useGT>): string | null {
  const parts: string[] = [];
  const you = w.lanes.filter((l) => l.move === "you").length;
  const agents = w.lanes.filter((l) => l.move === "agents").length;
  const reviewers = w.lanes.filter((l) => l.move === "reviewers").length;
  if (you > 0) {
    parts.push(
      gt`${plural(
        { count: you },
        {
          one: part`${{ count: you }} yours`,
          other: part`${{ count: you }} yours`,
        },
      )}`,
    );
  }
  if (agents > 0) {
    parts.push(
      gt`${plural(
        { count: agents },
        {
          one: part`${{ count: agents }} working`,
          other: part`${{ count: agents }} working`,
        },
      )}`,
    );
  }
  if (reviewers > 0) {
    parts.push(
      gt`${plural(
        { count: reviewers },
        {
          one: part`${{ count: reviewers }} in review`,
          other: part`${{ count: reviewers }} in review`,
        },
      )}`,
    );
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function SuggestionActions(props: {
  readonly suggestion: NonNullable<GoalNode["suggestion"]>;
  readonly threads: readonly WorkstreamThread[];
  readonly onEdit: () => void;
}) {
  const gt = useGT();
  const move = useWorkstreamMoves();
  const settleSuggestion = useWorkstreamSuggestionSettle();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  return (
    <View className="mt-2 gap-1.5">
      <View className="flex-row flex-wrap items-center gap-2">
        <Button
          size="compact"
          tone="primary"
          disabled={busy}
          loading={busy}
          label={gt`Accept`}
          onPress={() => {
            setBusy(true);
            setFailed(false);
            void move(props.threads, props.suggestion.name)
              .then((missing) => {
                if (missing.length > 0) {
                  setFailed(true);
                  return;
                }
                return settleSuggestion({ ...props.suggestion, threads: props.threads });
              })
              .finally(() => setBusy(false));
          }}
        />
        <Button
          size="compact"
          tone="secondary"
          disabled={busy}
          label={gt`Edit`}
          onPress={props.onEdit}
        />
        <Button
          size="compact"
          tone="text"
          disabled={busy}
          label={gt`Dismiss`}
          onPress={() => {
            setBusy(true);
            setFailed(false);
            void settleSuggestion({ ...props.suggestion, threads: props.threads }).finally(() =>
              setBusy(false),
            );
          }}
        />
      </View>
      {failed ? (
        <Text textRole="caption" className="text-danger-foreground">
          {gt`Some threads could not be moved. Check that their Mac is online and allows changes.`}
        </Text>
      ) : null}
    </View>
  );
}

function GoalRow(props: {
  readonly node: GoalNode;
  readonly context: GoalRowContext;
  readonly bordered?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { node, context } = props;
  const open = context.toggled.get(node.key) ?? context.depth >= OPENS_AT[node.level];
  const named = node.goal !== node.label;
  const next = node.workstream ? context.nextStep(node.workstream.name) : undefined;
  const tally = node.workstream ? workstreamTallySummary(node.workstream, gt) : null;
  const age =
    node.updatedAt > 0
      ? relativeTime(new Date(node.updatedAt).toISOString(), context.now, messages)
      : "";
  const suggestionThreads = node.suggestion
    ? node.children.flatMap((child) => (child.thread ? [child.thread] : []))
    : [];

  const titleLabel = node.suggestion?.joins ? gt`Add to ${{ name: node.label }}` : node.label;

  const metaParts: string[] = [];
  if (named) metaParts.push(titleLabel);
  if (tally) metaParts.push(tally);
  if (node.suggestion?.source === "project") metaParts.push(gt`Same project`);
  if (node.suggestion) {
    metaParts.push(
      gt`${plural(
        { count: node.children.length },
        {
          one: part`${{ count: node.children.length }} thread`,
          other: part`${{ count: node.children.length }} threads`,
        },
      )}`,
    );
  }
  if (node.thread) {
    const state =
      node.level === "subagent" && node.tone === "moving"
        ? gt`Working`
        : threadStateLabel(node.thread, gt);
    metaParts.push(`${context.machineLabel(node.thread)} · ${state}`);
  }
  if (node.finished) {
    metaParts.push(
      gt`${plural(
        { count: node.finished },
        {
          one: part`+${{ count: node.finished }} finished`,
          other: part`+${{ count: node.finished }} finished`,
        },
      )}`,
    );
  }
  if (next) metaParts.push(gt`Next: ${{ step: next }}`);

  const canNavigate = Boolean(node.workstream || node.thread);
  const handleNavigate = () => {
    if (node.workstream) context.onOpenWorkstream(node.workstream.name);
    else if (node.thread) context.onOpenThread(node.thread);
  };

  const content = (
    <View className="min-w-0 flex-1 gap-0.5">
      <View className="flex-row items-start justify-between gap-2">
        <Text
          textRole="footnote"
          className={`min-w-0 flex-1 text-foreground ${
            node.level === "workstream" || node.suggestion ? "font-t3-medium" : ""
          }`}
        >
          {named ? node.goal : titleLabel}
        </Text>
        {age ? (
          <Text textRole="caption" className="shrink-0 text-foreground-muted">
            {age}
          </Text>
        ) : null}
      </View>
      {node.suggestion || metaParts.length > 0 ? (
        <View className="flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
          {node.suggestion ? (
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text textRole="caption" className="font-t3-medium text-primary-text">
                {gt`Suggested`}
              </Text>
            </View>
          ) : null}
          {metaParts.length > 0 ? (
            <Text textRole="caption" className="min-w-0 flex-1 text-foreground-muted">
              {metaParts.join(" · ")}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );

  const rowDisplayTitle = named ? node.goal : titleLabel;

  return (
    <View className={props.bordered ? "border-t border-border/60" : undefined}>
      <View className="flex-row items-start gap-1.5 py-2.5">
        {node.children.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: open }}
            accessibilityLabel={
              open
                ? gt`Collapse ${{ goal: rowDisplayTitle }}`
                : gt`Expand ${{ goal: rowDisplayTitle }}`
            }
            hitSlop={8}
            onPress={() => context.toggle(node.key, !open)}
            className="min-h-[44px] min-w-[32px] -my-2 -ml-1 items-center justify-center active:opacity-70"
          >
            <SymbolView
              name={open ? "chevron.down" : "chevron.right"}
              size={11}
              tintColorClassName="accent-icon-muted"
            />
          </Pressable>
        ) : (
          <View className="w-[24px] shrink-0" />
        )}
        <View className="mt-1.5 shrink-0">
          <WorkstreamToneDot tone={node.tone} size={8} />
        </View>
        <View className="min-w-0 flex-1">
          {canNavigate ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={[named ? node.goal : titleLabel, ...metaParts]
                .filter(Boolean)
                .join(". ")}
              onPress={handleNavigate}
              className="active:opacity-70"
            >
              {content}
            </Pressable>
          ) : (
            content
          )}
          {node.suggestion && context.canSettleSuggestions ? (
            <SuggestionActions
              suggestion={node.suggestion}
              threads={suggestionThreads}
              onEdit={() => context.onEditSuggestion(node.suggestion!, suggestionThreads)}
            />
          ) : null}
        </View>
      </View>
      {open && node.children.length > 0 ? (
        <View className="ml-4 border-l border-border/60 pl-3">
          {node.children.map((child, idx) => (
            <GoalRow key={child.key} node={child} context={context} bordered={idx > 0} />
          ))}
        </View>
      ) : null}
    </View>
  );
}

export function WorkstreamGoalsScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const isFocused = useIsFocused();
  const goBack = useWorkspaceBackNavigation();
  const data = useWorkstreams();
  const operableIds = useAtomValue(operableEnvironmentIdsAtom);
  const depth = useAtomValue(workstreamGoalZoomAtom);
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [showAll, setShowAll] = useState(false);
  const [settledOpen, setSettledOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const organizer = data.organizer;
  const organizerOperable = organizer !== null && operableIds.includes(organizer);
  const connectedCount = [...data.environments.presentationById.values()].filter(
    (p) => p.connection.phase === "connected",
  ).length;
  const missingWriteAccess =
    connectedCount > 0 && (operableIds.length === 0 || (organizer !== null && !organizerOperable));
  const digestVersionKey = data.digests.map((d) => d.latestMessageId ?? "").join(",");
  const syncTriggerKey = `${organizer ?? ""}:${organizerOperable ? 1 : 0}:${data.threads.length}:${data.digests.length}:${digestVersionKey}`;

  const onRedirectDisabled = useEffectEvent(() => {
    goBack();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leave Goals screen if workstreams are turned off in Settings
  useEffect(() => {
    if (!data.enabled) onRedirectDisabled();
  }, [data.enabled]);

  const onForceSyncGoals = useEffectEvent((_organizerId: string) => {
    void syncWorkstreamGoals(true);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh stored goal lines and suggestions on entry, focus return, organizer reconnect, or app foreground (pure read-only RPCs)
  useEffect(() => {
    if (!data.enabled || !isFocused || !organizer || !organizerOperable) return;
    onForceSyncGoals(organizer);
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") onForceSyncGoals(organizer);
    });
    return () => sub.remove();
  }, [data.enabled, isFocused, organizer, organizerOperable]);

  const onSyncGoals = useEffectEvent((_triggerKey: string) => {
    void syncWorkstreamGoals(false);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- incremental read-only load when new threads or digests arrive while Goals stays open
  useEffect(() => {
    if (!data.enabled || !isFocused || !organizerOperable) return;
    onSyncGoals(syncTriggerKey);
  }, [data.enabled, isFocused, organizerOperable, syncTriggerKey]);

  const activeSuggestions =
    organizer !== null && data.suggestionsOrganizer === organizer ? data.suggestions : [];
  const activeGoalLines =
    organizer !== null && data.goalLinesOrganizer === organizer ? data.goalLines : new Map();

  const map = buildGoalMapData({
    shells: data.shells,
    threads: data.threads,
    workstreams: data.workstreams,
    ungrouped: data.ungrouped,
    goals: data.goals,
    briefs: data.briefs,
    goalLines: activeGoalLines,
    suggestions: activeSuggestions,
  });

  const shown = showAll ? map.open : map.open.slice(0, 40);

  const onRefresh = () => {
    setRefreshing(true);
    void refreshWorkstreamReader()
      .then(() => syncWorkstreamGoals(true))
      .finally(() => setRefreshing(false));
  };

  const context: GoalRowContext = {
    depth,
    toggled,
    toggle: (key, open) => setToggled((current) => new Map(current).set(key, open)),
    machineLabel: (thread) =>
      data.environments.presentationById.get(thread.environmentId)?.entry.target.label ??
      gt`Unknown machine`,
    nextStep: (name) => data.briefs[name]?.nextStep,
    now: data.now,
    canSettleSuggestions: organizerOperable,
    onOpenWorkstream: (name) => navigation.dispatch(StackActions.push("Workstream", { name })),
    onOpenThread: (thread) =>
      navigation.dispatch(
        StackActions.push("Thread", {
          environmentId: thread.environmentId,
          threadId: thread.threadId,
        }),
      ),
    onEditSuggestion: (suggestion, threads) =>
      navigation.dispatch(
        StackActions.push("WorkstreamOrganize", {
          threads: threads.map((t) => ({
            environmentId: t.environmentId,
            threadId: t.threadId,
          })),
          suggestedName: suggestion.name,
          suggestion: { id: suggestion.id, name: suggestion.name },
        }),
      ),
  };

  const zoomOptions = [
    { value: 1 as const, label: gt`Goals` },
    { value: 2 as const, label: gt`Threads` },
    { value: 3 as const, label: gt`Subagents` },
  ];

  return (
    <View className="flex-1 bg-screen">
      <AppBar title={gt`Goals`} onBackToList={goBack} />
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-4 px-4 pt-3 pb-10"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            progressViewOffset={Platform.OS === "ios" ? 60 : undefined}
          />
        }
      >
        <OrganizerSettings compact />
        {connectedCount === 0 && data.environments.isReady ? (
          <View className="flex-row items-center gap-2.5 rounded-xl bg-subtle px-3.5 py-2.5">
            <SymbolView name="info.circle" size={16} tintColorClassName="accent-icon-muted" />
            <Text textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
              {gt`Connect a Mac to load goal summaries, suggestions, and build workstreams.`}
            </Text>
          </View>
        ) : missingWriteAccess ? (
          <View className="flex-row items-center gap-2.5 rounded-xl bg-subtle px-3.5 py-2.5">
            <SymbolView name="info.circle" size={16} tintColorClassName="accent-icon-muted" />
            <Text textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
              {gt`Write access on the organizer Mac is required for goal summaries, suggestions, and building workstreams.`}
            </Text>
          </View>
        ) : null}

        <BuildWorkstreamCard />

        <View className="gap-3 rounded-2xl border border-border bg-card p-4">
          <View className="gap-2">
            <Text
              textRole="caption"
              className="font-t3-bold uppercase tracking-wider text-foreground-muted"
            >
              {gt`What you are working on`}
            </Text>
            <SegmentedControl
              size="compact"
              variant="card"
              options={zoomOptions}
              selected={depth}
              onSelect={(value) => {
                appAtomRegistry.set(workstreamGoalZoomAtom, value);
                setToggled(new Map());
              }}
            />
          </View>

          {map.open.length > 0 ? (
            <View>
              {shown.map((node, idx) => (
                <GoalRow key={node.key} node={node} context={context} bordered={idx > 0} />
              ))}
            </View>
          ) : (
            <EmptyState
              title={gt`No open goals`}
              detail={gt`Active workstreams, threads, and suggested groupings will appear here.`}
              variant="plain"
            />
          )}

          {shown.length < map.open.length ? (
            <Button
              size="compact"
              tone="text"
              label={gt`Show more`}
              onPress={() => setShowAll(true)}
            />
          ) : null}

          {map.settled.length > 0 ? (
            <View className="border-t border-border/60 pt-2">
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: settledOpen }}
                onPress={() => setSettledOpen((v) => !v)}
                className="min-h-[44px] flex-row items-center justify-between py-2 active:opacity-70"
              >
                <View className="flex-row items-center gap-1.5">
                  <SymbolView
                    name={settledOpen ? "chevron.down" : "chevron.right"}
                    size={11}
                    tintColorClassName="accent-icon-muted"
                  />
                  <Text textRole="caption" className="font-t3-medium text-foreground-muted">
                    {gt`Settled`} · {map.settled.length}
                  </Text>
                </View>
              </Pressable>
              {settledOpen ? (
                <View>
                  {map.settled.map((node, idx) => (
                    <GoalRow key={node.key} node={node} context={context} bordered={idx > 0} />
                  ))}
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      </ScreenScrollView>
    </View>
  );
}
