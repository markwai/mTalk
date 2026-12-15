import { workstreamGoal } from "@t3tools/client-runtime/mtalk/workstreamModel";
import type { Workstream } from "@t3tools/client-runtime/mtalk/workstreams";
import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { use, useRef, useState } from "react";
import { Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { useContentTopInset } from "../../components/ui/useBarInset";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../../features/layout/workspace/WorkspaceTabsContext";
import { useSearchScrollRestoration } from "../../features/layout/workspace/useSearchScrollRestoration";
import { useSelectWorkspaceDetail } from "../../features/layout/workspace/useSelectWorkspaceDetail";
import { cn } from "../../lib/cn";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { NativePrimaryColumnContext } from "../../native/v5-workspace-context";
import { nextStepLabel, reviewLabel, reviewStatusLabel, reviewStatusStale } from "./reviewCopy";
import { WorkstreamToneDot } from "./WorkstreamToneDot";
import { useNavigation } from "@react-navigation/native";
import { OrganizerSettings } from "./OrganizerSettings";
import { useWorkstreamWriteAccess, useWorkstreams } from "./state";
import { refreshWorkstreamReader } from "./WorkstreamReader";

type WorkstreamsListItem =
  | { readonly kind: "banner"; readonly key: string; readonly message: string }
  | {
      readonly kind: "goals";
      readonly key: string;
      readonly suggestionCount: number;
    }
  | {
      readonly kind: "section";
      readonly key: string;
      readonly title: string;
      readonly count: number;
      readonly collapsible?: boolean;
      readonly expanded?: boolean;
    }
  | {
      readonly kind: "workstream";
      readonly key: string;
      readonly workstream: Workstream;
      readonly goal: string | null;
    }
  | {
      readonly kind: "ungrouped";
      readonly key: string;
      readonly count: number;
      readonly inReviewCount: number;
    }
  | { readonly kind: "empty"; readonly key: string };

export function WorkstreamsScreen(props: {
  readonly sidebar?: boolean;
  readonly selectedWorkstreamName?: string | null;
  readonly renderFrame?: (list: React.ReactNode) => React.ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const nativePrimaryColumn = use(NativePrimaryColumnContext);
  const workspace = useWorkspaceTabControls();
  const tabState = useWorkspaceTabsSelector((state) => state.tabs.workstreams);
  const selectDetail = useSelectWorkspaceDetail();
  const data = useWorkstreams();
  const navigation = useNavigation();
  const canWrite = useWorkstreamWriteAccess();
  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  const listRef = useRef<LegendListRef>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [settledExpanded, setSettledExpanded] = useState(false);

  const sidebar = props.sidebar ?? Boolean(nativePrimaryColumn);
  const selectedName =
    props.selectedWorkstreamName ?? nativePrimaryColumn?.selectedWorkstreamName ?? null;
  const query = tabState?.query ?? "";
  const initialScrollOffset = workspace?.getScrollOffset("workstreams") ?? 0;

  useSearchScrollRestoration(tabState?.searchMode, () => {
    const target = workspace?.getScrollOffset("workstreams") ?? 0;
    void listRef.current?.scrollToOffset({
      offset: Math.max(0, target) - contentTopInset,
      animated: false,
    });
  });

  const trimmed = query.trim().toLowerCase();
  const matches = (w: Workstream) => {
    if (!trimmed) return true;
    const goal = workstreamGoal(data.goals, data.briefs, w.name);
    if (w.name.toLowerCase().includes(trimmed)) return true;
    if (goal !== null && goal.toLowerCase().includes(trimmed)) return true;
    return w.threads.some(
      (t) =>
        t.title.toLowerCase().includes(trimmed) ||
        t.pullRequests.some(
          (p) =>
            `#${p.number}`.includes(trimmed) ||
            String(p.number) === trimmed ||
            (p.snapshot?.title.toLowerCase().includes(trimmed) ?? false),
        ),
    );
  };

  const filtered = data.workstreams.filter(matches);
  const working = filtered.filter((w) => w.section === "working");
  const inReview = filtered.filter((w) => w.section === "review");
  const notActive = filtered.filter((w) => w.section === "inactive");
  const settled = filtered.filter((w) => w.section === "settled");
  const showSettled = settledExpanded || trimmed.length > 0;

  const items: WorkstreamsListItem[] = [];
  const connectedCount = [...data.environments.presentationById.values()].filter(
    (p) => p.connection.phase === "connected",
  ).length;
  if (connectedCount === 0 && data.environments.isReady) {
    items.push({
      kind: "banner",
      key: "banner:offline",
      message: gt`Connect a Mac to update workstreams and send messages.`,
    });
  }

  if (!trimmed && data.environments.isReady) {
    const activeSuggestionCount =
      data.organizer !== null && data.suggestionsOrganizer === data.organizer
        ? data.suggestions.length
        : 0;
    items.push({
      kind: "goals",
      key: "header:goals",
      suggestionCount: activeSuggestionCount,
    });
  }

  const pushSection = (
    key: string,
    title: string,
    rows: readonly Workstream[],
    options?: { collapsible?: boolean; expanded?: boolean },
  ) => {
    if (rows.length === 0) return;
    items.push({
      kind: "section",
      key: `section:${key}`,
      title,
      count: rows.length,
      collapsible: options?.collapsible,
      expanded: options?.expanded,
    });
    if (options?.collapsible && !options.expanded) return;
    for (const w of rows) {
      items.push({
        kind: "workstream",
        key: `ws:${w.name}`,
        workstream: w,
        goal: workstreamGoal(data.goals, data.briefs, w.name),
      });
    }
  };

  pushSection("working", gt`Working`, working);
  pushSection("review", gt`In review`, inReview);
  pushSection("inactive", gt`Not active`, notActive);
  pushSection("settled", gt`Settled`, settled, {
    collapsible: true,
    expanded: showSettled,
  });

  if (data.ungrouped.length > 0 && !trimmed) {
    items.push({
      kind: "ungrouped",
      key: "footer:ungrouped",
      count: data.ungrouped.length,
      inReviewCount: data.ungroupedInReview.length,
    });
  } else if (!trimmed && data.environments.isReady && filtered.length === 0) {
    items.push({
      kind: "empty",
      key: "empty:workstreams",
    });
  }

  const onRefresh = () => {
    setRefreshing(true);
    void refreshWorkstreamReader().finally(() => setRefreshing(false));
  };

  const renderItem = ({ item }: { readonly item: WorkstreamsListItem }) => {
    if (item.kind === "banner") {
      return (
        <View className="mx-4 my-2 flex-row items-center gap-2.5 rounded-xl bg-subtle px-3.5 py-2.5">
          <SymbolView name="info.circle" size={16} tintColorClassName="accent-icon-muted" />
          <Text textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
            {item.message}
          </Text>
        </View>
      );
    }

    if (item.kind === "goals") {
      const selected = selectedName === "__goals__";
      const suggestionText =
        item.suggestionCount > 0
          ? gt`${plural(
              { count: item.suggestionCount },
              {
                one: part`${{ count: item.suggestionCount }} suggestion`,
                other: part`${{ count: item.suggestionCount }} suggestions`,
              },
            )}`
          : null;
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            suggestionText ? gt`Goals, ${{ summary: suggestionText }}` : gt`Goals`
          }
          accessibilityState={{ selected: selected && sidebar }}
          onPress={() => selectDetail({ name: "WorkstreamGoals", params: undefined })}
          className={cn(
            "mx-2 mt-2 min-h-[44px] flex-row items-center justify-between rounded-xl px-3 py-2.5 active:opacity-70",
            selected && sidebar ? "bg-subtle" : "bg-card border border-border/60",
          )}
        >
          <View className="min-w-0 flex-1 flex-row items-center gap-2.5">
            <SymbolView name="target" size={17} tintColorClassName="accent-primary" />
            <View className="min-w-0 flex-1">
              <Text textRole="body" className="font-t3-medium text-foreground">
                {gt`Goals`}
              </Text>
              <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
                {suggestionText ?? gt`Goal map, suggestions & build`}
              </Text>
            </View>
          </View>
          <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-muted" />
        </Pressable>
      );
    }

    if (item.kind === "section") {
      if (item.collapsible) {
        return (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: item.expanded }}
            accessibilityLabel={gt`${{ title: item.title }} (${{ count: item.count }})`}
            onPress={() => setSettledExpanded((v) => !v)}
            className="mt-2 min-h-[44px] flex-row items-center justify-between px-4 py-2 active:opacity-70"
          >
            <View className="flex-row items-center gap-1.5">
              <SymbolView
                name={item.expanded ? "chevron.down" : "chevron.right"}
                size={11}
                tintColorClassName="accent-icon-muted"
              />
              <Text
                textRole="caption"
                className="font-t3-bold uppercase tracking-wider text-foreground-muted"
              >
                {item.title}
              </Text>
            </View>
            <Text textRole="caption" className="text-foreground-muted">
              {item.count}
            </Text>
          </Pressable>
        );
      }
      return (
        <View className="mt-3 flex-row items-center justify-between px-4 py-1.5">
          <Text
            textRole="caption"
            className="font-t3-bold uppercase tracking-wider text-foreground-muted"
          >
            {item.title}
          </Text>
          <Text textRole="caption" className="text-foreground-muted">
            {item.count}
          </Text>
        </View>
      );
    }

    if (item.kind === "empty") {
      return (
        <View className="px-8 py-12">
          <EmptyState
            title={gt`No workstreams yet`}
            detail={gt`A workstream appears after you group threads or send its first draft.`}
            variant="plain"
          />
        </View>
      );
    }

    if (item.kind === "ungrouped") {
      const selected = selectedName === "__ungrouped__";
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`${plural(
            { count: item.count },
            {
              one: part`Ungrouped threads, ${{ count: item.count }} thread`,
              other: part`Ungrouped threads, ${{ count: item.count }} threads`,
            },
          )}`}
          onPress={() => selectDetail({ name: "WorkstreamUngrouped", params: undefined })}
          className={cn(
            "mx-2 mt-3 min-h-[44px] flex-row items-center justify-between rounded-xl px-3 py-3 active:opacity-70",
            selected && sidebar ? "bg-subtle" : "bg-transparent",
          )}
        >
          <View className="min-w-0 flex-1 flex-row items-center gap-2.5">
            <SymbolView name="folder" size={16} tintColorClassName="accent-icon-muted" />
            <Text textRole="body" className="font-t3-medium text-foreground">
              {gt`Ungrouped threads`}
            </Text>
          </View>
          <View className="flex-row items-center gap-2">
            {item.inReviewCount > 0 ? (
              <Text textRole="caption" className="text-update-foreground">
                {gt`${plural(
                  { count: item.inReviewCount },
                  {
                    one: part`${{ count: item.inReviewCount }} in review`,
                    other: part`${{ count: item.inReviewCount }} in review`,
                  },
                )}`}
              </Text>
            ) : null}
            <Text textRole="footnote" className="text-foreground-muted">
              {item.count}
            </Text>
            <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-muted" />
          </View>
        </Pressable>
      );
    }

    const w = item.workstream;
    const selected = selectedName === w.name;
    const topLane =
      w.lanes.find((l) => l.move === "you") ??
      w.lanes.find((l) => l.move === "agents") ??
      w.lanes.find((l) => l.move === "reviewers") ??
      w.lanes[0];
    const reviewLanes = w.lanes.filter((l) => l.move === "reviewers");
    const subtitle =
      w.section === "review" && reviewLanes[0]
        ? reviewLanes[0].status
          ? reviewStatusLabel(reviewLanes[0].status, gt, messages, data.now)
          : reviewLanes[0].phase
            ? reviewLabel(reviewLanes[0].phase, gt)
            : gt`In review`
        : topLane
          ? nextStepLabel(topLane, gt, messages, data.now)
          : null;
    const staleReview =
      w.section === "review" &&
      reviewLanes[0]?.status != null &&
      reviewStatusStale(reviewLanes[0].status, data.now);
    const youCount = w.lanes.filter((l) => l.move === "you").length;
    const agentCount = w.lanes.filter((l) => l.move === "agents").length;
    const reviewCount = reviewLanes.length;
    const metaParts: string[] = [];
    if (youCount > 0) {
      metaParts.push(
        gt`${plural(
          { count: youCount },
          {
            one: part`${{ count: youCount }} yours`,
            other: part`${{ count: youCount }} yours`,
          },
        )}`,
      );
    }
    if (agentCount > 0) {
      metaParts.push(
        gt`${plural(
          { count: agentCount },
          {
            one: part`${{ count: agentCount }} working`,
            other: part`${{ count: agentCount }} working`,
          },
        )}`,
      );
    }
    if (reviewCount > 0 && w.section !== "review") {
      metaParts.push(
        gt`${plural(
          { count: reviewCount },
          {
            one: part`${{ count: reviewCount }} in review`,
            other: part`${{ count: reviewCount }} in review`,
          },
        )}`,
      );
    }
    const threadCountLabel = gt`${plural(
      { count: w.threads.length },
      {
        one: part`${{ count: w.threads.length }} thread`,
        other: part`${{ count: w.threads.length }} threads`,
      },
    )}`;
    const rowAccessibilityLabel = [
      w.name,
      threadCountLabel,
      item.goal,
      subtitle,
      metaParts.length > 0 ? metaParts.join(", ") : null,
    ]
      .filter((entry): entry is string => Boolean(entry))
      .join(". ");

    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={rowAccessibilityLabel}
        accessibilityState={{ selected: selected && sidebar }}
        onPress={() => selectDetail({ name: "Workstream", params: { name: w.name } })}
        className={cn(
          "mx-2 my-0.5 flex-row items-start gap-2.5 rounded-xl px-3 py-2.5 active:opacity-70",
          selected && sidebar ? "bg-subtle" : "bg-transparent",
        )}
      >
        <View className="mt-1.5">
          <WorkstreamToneDot tone={w.tone} size={9} />
        </View>
        <View className="min-w-0 flex-1 gap-0.5">
          <View className="flex-row items-center justify-between gap-2">
            <Text
              textRole="body"
              numberOfLines={1}
              className="min-w-0 flex-1 font-t3-bold text-foreground"
            >
              {w.name}
            </Text>
            <Text textRole="caption" className="text-foreground-muted">
              {w.threads.length}
            </Text>
          </View>
          {item.goal ? (
            <Text textRole="footnote" numberOfLines={2} className="text-foreground-muted">
              {item.goal}
            </Text>
          ) : null}
          {subtitle ? (
            <Text
              textRole="caption"
              numberOfLines={2}
              className={staleReview ? "text-warning-foreground" : "text-foreground-muted"}
            >
              {subtitle}
            </Text>
          ) : null}
          {metaParts.length > 0 ? (
            <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
              {metaParts.join(" · ")}
            </Text>
          ) : null}
        </View>
      </Pressable>
    );
  };

  const list = (
    <View className={sidebar ? "flex-1 bg-drawer" : "flex-1 bg-screen"}>
      <LegendList
        ref={listRef}
        data={items}
        ListHeaderComponent={
          !trimmed && data.environments.isReady ? (
            <View className="gap-2 px-3 py-2">
              {!data.workstreams.length ? (
                <Text
                  textRole="footnote"
                  className="text-foreground-muted"
                >{gt`Group the login bug, tests and PR under “Fix sign-in” to see what needs your decision.`}</Text>
              ) : null}
              <Pressable
                accessibilityRole="button"
                disabled={!canWrite}
                onPress={() =>
                  navigation.navigate("WorkstreamOrganize", { threads: [], creating: true })
                }
                className="rounded-xl bg-subtle p-3 disabled:opacity-50"
              >
                <Text textRole="body" className="text-foreground">{gt`Create workstream`}</Text>
              </Pressable>
              <OrganizerSettings compact />
            </View>
          ) : null
        }
        extraData={`${selectedName ?? ""}:${settledExpanded}:${data.now}`}
        keyExtractor={(item) => item.key}
        estimatedItemSize={76}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void onRefresh()}
            progressViewOffset={Platform.OS === "ios" ? 60 : undefined}
          />
        }
        alwaysBounceVertical
        showsVerticalScrollIndicator={Platform.OS !== "android"}
        renderScrollComponent={Platform.OS === "ios" ? NativeScrollView : undefined}
        contentInsetAdjustmentBehavior="never"
        contentInset={Platform.OS === "ios" ? { top: contentTopInset } : undefined}
        initialScrollOffset={
          initialScrollOffset > 0 ? initialScrollOffset - contentTopInset : undefined
        }
        contentContainerStyle={{
          paddingBottom: Math.max(insets.bottom, workspace?.bottomClearance ?? 0) + 16,
          flexGrow: items.length === 0 ? 1 : undefined,
        }}
        onScroll={(event) => {
          workspace?.recordScrollOffset(
            "workstreams",
            Math.max(0, event.nativeEvent.contentOffset.y + contentTopInset),
          );
        }}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        renderItem={renderItem}
        ListEmptyComponent={
          <View className="flex-1 items-center justify-center px-8 py-16">
            {!data.environments.isReady ? (
              <AppActivityIndicator size="large" />
            ) : (
              <EmptyState
                title={trimmed ? gt`No matching workstreams` : gt`No workstreams yet`}
                detail={
                  trimmed
                    ? gt`Try a different name, thread title, or PR number.`
                    : gt`A workstream appears after you group threads or send its first draft.`
                }
                variant="plain"
              />
            )}
          </View>
        }
      />
    </View>
  );

  return props.renderFrame ? props.renderFrame(list) : list;
}
