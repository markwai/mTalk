import { normalizeReviewGateRepository } from "@t3tools/contracts";
import { usePaneRole } from "../../components/ui/Pane";
import { Button } from "../../components/ui/Button";
import {
  applyPullRequestFilterChange,
  parsePullRequestQuery,
  pullRequestMenuFilters,
  typedAuthorsConflict,
} from "@t3tools/client-runtime/pull-request-query";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { use, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useAtomValue } from "@effect/atom-react";
import { Keyboard, Platform, Pressable, View } from "react-native";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { useContentTopInset } from "../../components/ui/useBarInset";
import { SymbolView } from "../../components/ui/AppSymbol";
import { EmptyState } from "../../components/ui/EmptyState";
import { NativePrimaryColumnContext } from "../../native/v5-workspace-context";
import { useNativeColumnLayoutMetrics } from "../../native/native-layout-metrics";
import { useWorkspaceState } from "../../state/workspace";
import { useProjects } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { PullRequestListRow } from "./PullRequestListRow";
import {
  PullRequestListFilters,
  usePullRequestListFilters,
  type PullRequestFilterMenu,
} from "./PullRequestListFilters";
import { SavedViewsMenu } from "../layout/workspace/SavedViewsMenu";
import { pullRequestViewMatches } from "./pullRequestSavedViews";
import { usePullRequestList } from "./usePullRequestList";
import { usePullRequestListControls } from "./usePullRequestListControls";
import { usePullRequestListActions } from "./usePullRequestListActions";
import {
  DEFAULT_PR_LIST_CONTROLS,
  distinctIgnoringCase,
  filterPullRequestList,
  pullRequestListCoveredRepositories,
  pullRequestListFacets,
  pullRequestListInput,
  pullRequestListRowsAreEqual,
  scopedPullRequestListKey as pullRequestKey,
  type EnvironmentPullRequestListEntry,
  withoutScratchProjectScope,
  pullRequestProjectChoices,
} from "./pullRequestList";
import { useDebouncedValue } from "../../state/queries";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../layout/workspace/WorkspaceTabsContext";
import { useSearchScrollRestoration } from "../layout/workspace/useSearchScrollRestoration";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { useNowAfter, useNowMinuteMs } from "../../lib/clock";
import { subscribeClipboardWriteStart } from "../../lib/clipboardWriteObserver";
import { Toast } from "../../components/ui/Toast";
import {
  selectGateEntry,
  selectReviewGateRepository,
  reviewGateQueueRows,
  reviewGateQueueKey,
  reviewGateQueueRevalidation,
  reviewGateRequestHtml,
  type ReviewGateQueueBlockReason,
  type ReviewGateQueueRow,
} from "./reviewGateQueue";

const queueControls = { ...DEFAULT_PR_LIST_CONTROLS, involvement: "authored" } as const;

type PullRequestScreenView = "browse" | "needs-action" | "authored";

type CopyReadyReviewGateResult =
  | { readonly kind: "aborted" }
  | {
      readonly kind: "copied";
      readonly copied: boolean;
      readonly count: number;
      readonly changed: number;
      readonly failed: number;
    }
  | { readonly kind: "empty"; readonly failed: boolean };

async function copyReadyReviewGateLinks(
  rows: readonly ReviewGateQueueRow<EnvironmentPullRequestListEntry>[],
  repository: string,
  revalidate: ReturnType<typeof usePullRequestList>["revalidate"],
  signal: AbortSignal,
  release: () => void,
): Promise<CopyReadyReviewGateResult> {
  const fresh = await revalidate(
    signal,
    rows.map((row) => row.entry),
  );
  if (signal.aborted) return { kind: "aborted" };
  const freshByKey = new Map(
    reviewGateQueueRows(fresh.entries, fresh.viewers, repository).map((row) => [
      reviewGateQueueKey(row.entry),
      row,
    ]),
  );
  const failedEnvironmentIds = new Set(fresh.errors.map((error) => String(error.environmentId)));
  const revalidated = reviewGateQueueRevalidation(rows, freshByKey, failedEnvironmentIds);
  if (!revalidated.ready.length) return { kind: "empty", failed: revalidated.failed > 0 };
  release();
  const copied = await tryCopyTextWithHaptic(reviewGateRequestHtml(revalidated.ready), {
    target: "review gate links",
    html: true,
  });
  return {
    kind: "copied",
    copied,
    count: revalidated.ready.length,
    changed: revalidated.changed,
    failed: revalidated.failed,
  };
}

function PullRequestListError(props: { readonly message: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.message}
      accessibilityState={{ expanded }}
      onPress={() => setExpanded((value) => !value)}
      // A long press selects the text; collapsing under that selection crashes Android's
      // smart-select animation, so it must not also count as a press.
      onLongPress={() => undefined}
      className="min-h-[44px] android:min-h-[48px] flex-row items-center gap-3 px-4 py-2.5 active:opacity-70"
    >
      <SymbolView
        name="exclamationmark.triangle"
        size={18}
        tintColorClassName="accent-icon-muted"
      />
      <Text
        selectable={expanded}
        numberOfLines={expanded ? undefined : 1}
        ellipsizeMode="tail"
        className="min-w-0 flex-1 text-sm text-foreground-muted"
      >
        {props.message}
      </Text>
      <SymbolView
        name={expanded ? "chevron.up" : "chevron.down"}
        size={11}
        tintColorClassName="accent-icon-muted"
      />
    </Pressable>
  );
}

export function PullRequestsScreen(
  props: {
    readonly sidebar?: boolean;
    readonly selectedPullRequestKey?: string | null;
    /**
     * Places the list under a header that opens the full filter menu (the Android toolbar). The
     * filters live here, so the header gets them in the same render as the list.
     */
    readonly renderFrame?: (filters: PullRequestFilterMenu | null, list: ReactNode) => ReactNode;
  } = {},
) {
  const navigation = useNavigation();
  const gt = useGT();
  const primaryColumn = use(NativePrimaryColumnContext);
  const workspace = useWorkspaceTabControls()!;
  const tab = useWorkspaceTabsSelector((state) => state.tabs.pullRequests)!;
  const { environments } = useWorkspaceState();
  // Without providers, so a provider status check does not re-render the list.
  const configs = useAtomValue(environmentPresentations.serverConfigsAtom);
  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  // UIKit insets the list by its column's safe area, which this context can report as 0.
  const columnSafeBottom = useNativeColumnLayoutMetrics()?.safeArea.bottom;
  const bottomSafeArea =
    Platform.OS === "ios" ? (columnSafeBottom ?? insets.bottom) : insets.bottom;
  const listRef = useRef<LegendListRef>(null);
  const [initialScrollOffset] = useState(() => workspace.getScrollOffset("pullRequests"));
  useSearchScrollRestoration(tab.searchMode, () => {
    void listRef.current?.scrollToOffset({
      offset: tab.scrollOffset - contentTopInset,
      animated: false,
    });
  });
  const maintainVisiblePosition = {
    data: tab.searchMode === "resting",
    shouldRestorePosition: () => workspace.getScrollOffset("pullRequests") > 0,
  };
  const debouncedQuery = useDebouncedValue(tab.query.trim(), 180);
  const query = tab.searchMode === "resting" ? "" : debouncedQuery;
  const typedQuery = tab.searchMode === "resting" ? "" : tab.query;
  const listControls = usePullRequestListControls();
  const selectedEnvironmentId = listControls.environmentId;
  const environmentId = environments.some((item) => item.environmentId === selectedEnvironmentId)
    ? selectedEnvironmentId
    : null;
  const selectDetail = useSelectWorkspaceDetail();
  const selectPullRequest = (item: EnvironmentPullRequestListEntry) => {
    Keyboard.dismiss();
    const params = {
      environmentId: String(item.environmentId),
      projectId: String(item.projectId),
      repository: item.repository,
      number: item.number,
      host: item.host,
      initialSummary: item,
    };
    selectDetail({ name: "PullRequest", params });
  };
  const allProjects = useProjects();
  const savedControls = listControls.controlsFor(environmentId);
  const controls = useMemo(
    () => withoutScratchProjectScope(savedControls, allProjects),
    [allProjects, savedControls],
  );
  const reviewGateRepository = useMemo(
    () =>
      selectReviewGateRepository(
        environments.map((environment) => ({
          environmentId: environment.environmentId,
          connected: environment.connectionState === "connected",
          reviewGateRepository: configs.get(environment.environmentId)?.settings
            .mtalkReviewGateRepository,
        })),
      ),
    [configs, environments],
  );
  const [selectedView, setScreenView] = useState<PullRequestScreenView>("browse");
  const screenView =
    reviewGateRepository !== null && tab.searchMode === "resting" ? selectedView : "browse";
  const queueMode = screenView !== "browse";
  const activeControls = queueMode ? queueControls : controls;
  const activeEnvironmentId = queueMode ? null : environmentId;
  const activeQuery = queueMode ? "" : query;
  const targets = useMemo(
    () =>
      environments
        .filter((environment) => {
          const config = configs.get(environment.environmentId);
          if (config === undefined) return false;
          if (
            queueMode &&
            normalizeReviewGateRepository(config.settings.mtalkReviewGateRepository) !==
              reviewGateRepository
          ) {
            return false;
          }
          return (
            (activeEnvironmentId === null || environment.environmentId === activeEnvironmentId) &&
            (!activeControls.projectEnvironmentId ||
              environment.environmentId === activeControls.projectEnvironmentId)
          );
        })
        .sort((left, right) => left.environmentId.localeCompare(right.environmentId))
        .map((environment) => ({
          environmentId: environment.environmentId,
          input: {
            ...pullRequestListInput(activeControls, activeQuery),
            ...(queueMode ? { host: "github.com" } : {}),
          },
        })),
    [
      environments,
      activeEnvironmentId,
      configs,
      activeControls,
      activeQuery,
      queueMode,
      reviewGateRepository,
    ],
  );
  const result = usePullRequestList(targets);
  const connectedTargets = targets.filter((target) =>
    environments.some(
      (environment) =>
        environment.environmentId === target.environmentId &&
        environment.connectionState === "connected",
    ),
  );
  const { actions, select, busyKey } = usePullRequestListActions(
    connectedTargets.map((target) => target.environmentId),
    result.updateEntry,
  );
  const paneRole = usePaneRole();
  const sidebar = props.sidebar === true || (primaryColumn !== null && paneRole === "sidebar");
  const selectedKey = props.selectedPullRequestKey ?? primaryColumn?.selectedPullRequestKey;
  const connectedKey = connectedTargets.map((target) => target.environmentId).join("\n");
  const connectedEnvironmentIds = useMemo(
    () => new Set(connectedKey ? connectedKey.split("\n") : []),
    [connectedKey],
  );
  const coveredRepositories = useMemo(
    () =>
      pullRequestListCoveredRepositories(
        result.answeredHeads,
        allProjects,
        connectedEnvironmentIds,
      ),
    [result.answeredHeads, allProjects, connectedEnvironmentIds],
  );
  const minute = useNowMinuteMs(queueMode);
  // A new digest can arrive partway through the current minute.
  const latestSnapshotMs = useMemo(
    () =>
      queueMode
        ? result.entries.reduce(
            (latest, entry) =>
              Math.max(latest, entry.reviewGate ? Date.parse(entry.reviewGate.snapshotAt) || 0 : 0),
            0,
          )
        : null,
    [queueMode, result.entries],
  );
  const now = Math.max(minute, useNowAfter(latestSnapshotMs));
  const { entries, gateRows } = useMemo(() => {
    const entries = filterPullRequestList(
      result.entries,
      activeControls,
      result.data.viewers,
      activeQuery,
      result.data.localSearchHosts,
      connectedEnvironmentIds,
      coveredRepositories,
      queueMode ? (group) => selectGateEntry(group, now) : undefined,
    );
    const gateRows =
      queueMode && reviewGateRepository !== null
        ? [
            ...reviewGateQueueRows(
              entries,
              result.data.viewers,
              reviewGateRepository,
              now,
              connectedEnvironmentIds,
            ),
          ].sort(
            (left, right) =>
              Number(right.state === "ready") - Number(left.state === "ready") ||
              Number(right.state === "blocked") - Number(left.state === "blocked"),
          )
        : [];
    return { entries, gateRows };
  }, [
    now,
    result.entries,
    activeControls,
    result.data,
    activeQuery,
    connectedEnvironmentIds,
    coveredRepositories,
    queueMode,
    reviewGateRepository,
  ]);
  const gateStatusByKey = useMemo(
    () => new Map(gateRows.map((row) => [pullRequestKey(row.entry), row] as const)),
    [gateRows],
  );
  const readyGateRows = useMemo(() => gateRows.filter((row) => row.state === "ready"), [gateRows]);
  const listEntries = useMemo(() => {
    if (!queueMode) return entries;
    return gateRows
      .filter(
        (row) => screenView === "authored" || row.state === "ready" || row.state === "blocked",
      )
      .map((row) => row.entry);
  }, [entries, gateRows, queueMode, screenView]);
  const [copying, setCopying] = useState(false);
  const [copyNotice, setCopyNotice] = useState<{
    readonly repository: string;
    readonly message: string;
    readonly tone: "success" | "warning" | "danger";
  } | null>(null);
  if (copyNotice !== null && copyNotice.repository !== reviewGateRepository) {
    setCopyNotice(null);
  }
  const copyAbort = useRef<AbortController | null>(null);
  const selectionRevision = useWorkspaceTabsSelector((state) => state.selectionRevision);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel a pending clipboard write when leaving its queue.
  useLayoutEffect(() => {
    const cancel = () => copyAbort.current?.abort();
    const unsubscribe = navigation.addListener("blur", cancel);
    return () => {
      unsubscribe();
      cancel();
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Changing tabs, selection, or queue repository ends ownership of the clipboard.
  }, [navigation, selectionRevision, screenView, selectedKey, reviewGateRepository]);
  const reviewGateReasonLabel = (reason: ReviewGateQueueBlockReason | null) => {
    switch (reason) {
      case "draft":
        return gt`Draft PR`;
      case "changes-requested":
        return gt`Changes requested`;
      case "merge-conflicts":
        return gt`Merge conflicts`;
      case "needs-rebase":
        return gt`Needs rebase`;
      case "checks-failing":
        return gt`Checks failing`;
      case "checks-running":
        return gt`Checks running`;
      case "checks-unavailable":
        return gt`Checks unavailable`;
      case "merge-state-unavailable":
        return gt`Merge state unavailable`;
      case "review-gate-unavailable":
        return gt`Review gate status unavailable`;
      case "review-gate-blocked":
        return gt`Not marked ready by Fleet`;
      default:
        return gt`Blocked`;
    }
  };
  const gateStateLabel = (row: ReviewGateQueueRow) => {
    if (row.state === "ready") return gt`Gate ready`;
    if (row.state === "approved") return gt`Gate approved`;
    if (row.state === "waiting") return gt`Gate waiting`;
    return gt`Gate blocked: ${{ reason: reviewGateReasonLabel(row.reason) }}`;
  };
  const gateOptions = [
    {
      value: "browse" as const,
      label: gt`Browse`,
    },
    {
      value: "needs-action" as const,
      label: gt`Needs action`,
    },
    {
      value: "authored" as const,
      label: gt`Authored`,
    },
  ];
  const gateHeader = (
    <View className="gap-3 px-4 pb-3 pt-2">
      <View accessibilityRole="tablist" className="flex-row gap-1 rounded-2xl bg-subtle p-1">
        {gateOptions.map((option) => {
          const selected = option.value === screenView;
          return (
            <Pressable
              key={option.value}
              accessibilityRole="tab"
              accessibilityLabel={option.label}
              accessibilityState={{ selected }}
              onPress={() => {
                if (option.value === screenView && option.value === selectedView) return;
                copyAbort.current?.abort();
                setCopyNotice(null);
                if (option.value !== "browse" && tab.searchMode !== "resting")
                  workspace.dispatch({ type: "cancel", tab: "pullRequests", scrollToTop: true });
                setScreenView(option.value);
              }}
              className={
                selected
                  ? "min-h-[44px] android:min-h-[48px] flex-1 items-center justify-center rounded-xl bg-screen px-2"
                  : "min-h-[44px] android:min-h-[48px] flex-1 items-center justify-center rounded-xl px-2 active:opacity-70"
              }
            >
              <Text
                className={
                  selected
                    ? "text-xs font-t3-bold text-foreground"
                    : "text-xs font-t3-medium text-foreground-muted"
                }
                numberOfLines={2}
                style={{ textAlign: "center" }}
              >
                {option.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {copyNotice &&
      copyNotice.repository === reviewGateRepository &&
      screenView === "needs-action" ? (
        <Toast
          message={copyNotice.message}
          tone={copyNotice.tone}
          onDismiss={() => setCopyNotice(null)}
        />
      ) : null}
      {screenView === "needs-action" ? (
        <View className="gap-2 rounded-2xl border border-border-subtle bg-subtle p-3">
          <View className="gap-0.5">
            <Text className="text-sm font-t3-semibold text-foreground">{gt`Review gates`}</Text>
            <Text className="text-xs text-foreground-muted">
              {gt`${{ ready: readyGateRows.length }} ready · ${{ blocked: gateRows.filter((row) => row.state === "blocked").length }} blocked · ${{ waiting: gateRows.filter((row) => row.state === "waiting").length }} waiting · ${{ approved: gateRows.filter((row) => row.state === "approved").length }} approved`}
            </Text>
          </View>
          <Button
            label={gt`Copy ready links`}
            accessibilityLabel={gt`Copy ready review-gate links`}
            accessibilityHint={gt`Copies Slack links without requesting a review gate.`}
            icon="doc.on.doc"
            fullWidth
            loading={copying}
            disabled={copying || !readyGateRows.length}
            onPress={() => {
              if (copyAbort.current || reviewGateRepository === null) return;
              const copyRepository = reviewGateRepository;
              const abortController = new AbortController();
              copyAbort.current = abortController;
              setCopying(true);
              setCopyNotice(null);
              const release = subscribeClipboardWriteStart(() => abortController.abort());
              void copyReadyReviewGateLinks(
                readyGateRows,
                copyRepository,
                result.revalidate,
                abortController.signal,
                release,
              )
                .then((outcome) => {
                  if (outcome.kind === "aborted" || abortController.signal.aborted) return;
                  if (outcome.kind === "empty") {
                    setCopyNotice({
                      repository: copyRepository,
                      message: outcome.failed
                        ? gt`Couldn’t recheck review-gate PRs.`
                        : gt`The queue changed. No links copied.`,
                      tone: "warning",
                    });
                    return;
                  }
                  setCopyNotice(
                    outcome.copied
                      ? {
                          repository: copyRepository,
                          message: [
                            gt`Copied ${{ count: outcome.count }}`,
                            outcome.changed ? gt`${{ changed: outcome.changed }} changed` : null,
                            outcome.failed
                              ? gt`Unable to recheck ${{ failed: outcome.failed }}`
                              : null,
                          ]
                            .filter(Boolean)
                            .join(" · "),
                          tone: outcome.changed > 0 || outcome.failed > 0 ? "warning" : "success",
                        }
                      : {
                          repository: copyRepository,
                          message: gt`Couldn’t copy review-gate links.`,
                          tone: "danger",
                        },
                  );
                })
                .catch(() => {
                  if (!abortController.signal.aborted)
                    setCopyNotice({
                      repository: copyRepository,
                      message: gt`Couldn’t recheck review-gate PRs.`,
                      tone: "danger",
                    });
                })
                .then(() => {
                  release();
                  if (copyAbort.current === abortController) {
                    copyAbort.current = null;
                    setCopying(false);
                  }
                });
            }}
          />
          <Text className="text-xs leading-4 text-foreground-muted">
            {gt`Copying prepares a Slack message. It does not request a review gate or change PR state. Gate pickup and results are not tracked here.`}
          </Text>
        </View>
      ) : null}
    </View>
  );
  const facets = useMemo(
    () => pullRequestListFacets(queueMode ? [] : result.entries),
    [queueMode, result.entries],
  );
  const [knownFacets, setKnownFacets] = useState({ environmentId, source: facets, ...facets });
  if (knownFacets.environmentId !== environmentId || knownFacets.source !== facets) {
    setKnownFacets((previous) => ({
      source: facets,
      environmentId,
      authors: distinctIgnoringCase([
        ...(previous.environmentId === environmentId ? previous.authors : []),
        ...facets.authors,
      ]).sort(),
      labels: distinctIgnoringCase([
        ...(previous.environmentId === environmentId ? previous.labels : []),
        ...facets.labels,
      ]).sort(),
      labelColors: {
        ...facets.labelColors,
        ...(previous.environmentId === environmentId ? previous.labelColors : {}),
      },
    }));
  }
  const labelColors =
    knownFacets.environmentId === environmentId ? knownFacets.labelColors : facets.labelColors;
  const projects = pullRequestProjectChoices(allProjects, {
    environmentId,
    controls,
    environmentLabels: new Map(
      environments.map((item) => [item.environmentId, item.environmentLabel]),
    ),
    servesPullRequests: (id) => configs.get(id)?.environment.capabilities.pullRequests === true,
  });
  const filters = usePullRequestListFilters({
    environments: environments.map((item) => ({
      id: String(item.environmentId),
      label: item.environmentLabel,
    })),
    environmentId,
    onEnvironmentChange: listControls.setEnvironmentId,
    value: {
      ...controls,
      filters: pullRequestMenuFilters(parsePullRequestQuery(typedQuery).filters, controls.filters),
    },
    hidesAuthor: typedAuthorsConflict(parsePullRequestQuery(typedQuery).filters),
    onChange: (next, reset) => {
      const update = applyPullRequestFilterChange(
        typedQuery,
        controls.filters,
        next.filters,
        reset,
      );
      listControls.setControls(environmentId, { ...next, filters: update.filters });
      if (update.query !== typedQuery)
        workspace.dispatch({ type: "query", tab: "pullRequests", query: update.query });
      void listRef.current?.scrollToOffset({
        offset: -contentTopInset,
        animated: false,
      });
    },
    authors: knownFacets.environmentId === environmentId ? knownFacets.authors : facets.authors,
    labels: knownFacets.environmentId === environmentId ? knownFacets.labels : facets.labels,
    labelColors,
    projects,
    onSearch: (kind) =>
      navigation.navigate("PullRequestFilterSearch", {
        kind,
        environmentId,
        environmentIds: targets.map((target) => String(target.environmentId)),
        suggestions: knownFacets.environmentId === environmentId ? knownFacets[kind] : facets[kind],
        labelColors,
      }),
  });
  const renderPullRequest = ({ item }: { readonly item: EnvironmentPullRequestListEntry }) => {
    const gateStatus =
      screenView === "browse" ? undefined : gateStatusByKey.get(pullRequestKey(item));
    return (
      <PullRequestListRow
        item={item}
        onSelect={selectPullRequest}
        getActions={actions}
        onAction={select}
        gateStatusLabel={gateStatus ? gateStateLabel(gateStatus) : undefined}
        busy={busyKey === pullRequestKey(item)}
        selected={selectedKey === pullRequestKey(item)}
        sidebar={sidebar}
      />
    );
  };
  const list = (
    <View className={sidebar ? "flex-1 bg-drawer" : "flex-1 bg-screen"}>
      <LegendList
        ref={listRef}
        data={listEntries}
        extraData={`${selectedKey}:${busyKey}:${screenView}:${now}:${connectedKey}`}
        keyExtractor={pullRequestKey}
        itemsAreEqual={pullRequestListRowsAreEqual}
        estimatedItemSize={88}
        drawDistance={1_000}
        maintainVisibleContentPosition={result.continued ? maintainVisiblePosition : false}
        onEndReached={() => void result.loadMore()}
        onEndReachedThreshold={0.5}
        onViewableItemsChanged={result.onViewableItemsChanged}
        refreshControl={
          <RefreshControl
            refreshing={result.refreshing}
            onRefresh={() => void result.onRefresh()}
            // The list already accounts for the navigation header in its content inset.
            progressViewOffset={Platform.OS === "ios" ? 60 : undefined}
          />
        }
        alwaysBounceVertical
        // Android flashes a list's scrollbar whenever it becomes visible, which was every return
        // to this tab. The thread list shows none either.
        showsVerticalScrollIndicator={Platform.OS !== "android"}
        recycleItems
        renderScrollComponent={Platform.OS === "ios" ? NativeScrollView : undefined}
        contentInsetAdjustmentBehavior="never"
        contentInset={Platform.OS === "ios" ? { top: contentTopInset } : undefined}
        // A plain offset: LegendList adds the list header to an index-based restore, which
        // landed every return one header lower.
        initialScrollOffset={
          initialScrollOffset > 0 ? initialScrollOffset - contentTopInset : undefined
        }
        contentContainerStyle={{
          paddingBottom: Math.max(bottomSafeArea, workspace.bottomClearance),
        }}
        onScroll={(event) => {
          workspace.recordScrollOffset(
            "pullRequests",
            Math.max(0, event.nativeEvent.contentOffset.y + contentTopInset),
          );
        }}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        renderItem={renderPullRequest}
        // Lifted above the rows so an iOS filter menu's dismissal morph is not covered.
        ListHeaderComponentStyle={{ zIndex: 1 }}
        ListHeaderComponent={
          <>
            {reviewGateRepository !== null ? gateHeader : null}
            {screenView === "browse" ? (
              <PullRequestListFilters
                sidebar={sidebar}
                savedViewsMenu={
                  <SavedViewsMenu
                    read={(preferences) => preferences.pullRequestSavedViews}
                    write={(pullRequestSavedViews) => ({ pullRequestSavedViews })}
                    list="pullRequest"
                    suggestedName={
                      controls.involvement === "reviewing" ? gt`PRs Requesting My Review` : ""
                    }
                    matches={pullRequestViewMatches}
                    scope={{
                      environmentId,
                      controls,
                      query: tab.searchMode === "resting" ? "" : tab.query,
                    }}
                    onApply={async (view) => {
                      await listControls.applyView(view);
                      setScreenView("browse");
                      workspace.dispatch(
                        view.query.trim()
                          ? { type: "search", tab: "pullRequests" }
                          : { type: "cancel", tab: "pullRequests", scrollToTop: true },
                      );
                      workspace.dispatch({
                        type: "query",
                        tab: "pullRequests",
                        query: view.query.trim(),
                      });
                      void listRef.current?.scrollToOffset({
                        offset: Platform.OS === "ios" ? -insets.top : 0,
                        animated: false,
                      });
                    }}
                  />
                }
                filters={filters}
              />
            ) : null}
            {result.data?.errors.length ? (
              <View key={JSON.stringify(targets)}>
                {result.data.errors.map((error) => (
                  <PullRequestListError
                    key={`${error.environmentId} ${error.projectTitle} ${error.message}`}
                    message={`${error.projectTitle || environments.find((environment) => environment.environmentId === error.environmentId)?.environmentLabel || gt({ context: "fallback name for a server" })`Environment`}: ${error.message}`}
                  />
                ))}
              </View>
            ) : null}
          </>
        }
        ListFooterComponent={
          result.loadingMore ? (
            <View className="items-center py-5">
              <AppActivityIndicator
                colorClassName="accent-icon"
                accessibilityLabel={gt`Loading more pull requests`}
              />
            </View>
          ) : result.loadMoreError ? (
            <View className="items-center gap-2 px-8 py-4">
              <Text className="text-xs text-foreground-muted">{result.loadMoreError}</Text>
              <Button
                label={gt`Try again`}
                accessibilityLabel={gt`Retry loading more pull requests`}
                onPress={() => void result.loadMore(true)}
              />
            </View>
          ) : result.hasMore ? (
            // A filtered page can be too short to scroll, which leaves nothing to reach the end of.
            <View className="items-center py-4">
              <Button
                label={gt`Load more`}
                accessibilityLabel={gt`Load more pull requests`}
                onPress={() => void result.loadMore()}
              />
            </View>
          ) : undefined
        }
        ListEmptyComponent={
          result.isPending && connectedTargets.length > 0 ? (
            <View className="items-center py-12">
              <AppActivityIndicator colorClassName="accent-icon" />
            </View>
          ) : queueMode && result.hasMore && connectedTargets.length > 0 ? null : (
            <View className="px-8 py-12">
              <EmptyState
                title={
                  result.error
                    ? gt`Couldn't load pull requests`
                    : targets.length && connectedTargets.length === 0
                      ? gt`Environment offline`
                      : !targets.length
                        ? gt`Connect an environment`
                        : screenView === "needs-action"
                          ? gt`No PRs need a review gate`
                          : screenView === "authored"
                            ? gt`No authored pull requests`
                            : query
                              ? gt`No results`
                              : gt`No matching pull requests`
                }
                detail={
                  result.error ??
                  (targets.length && connectedTargets.length === 0
                    ? gt`Reconnect to load pull requests that aren't saved on this device.`
                    : !targets.length
                      ? gt`Add an environment in Settings to browse its pull requests.`
                      : screenView === "needs-action"
                        ? gt`Open authored PRs appear here when they are ready for a review gate or blocked by a prerequisite.`
                        : screenView === "authored"
                          ? gt`Pull requests authored by you appear here.`
                          : gt`Pull requests from the selected environments' projects appear here.`)
                }
                variant="plain"
              />
            </View>
          )
        }
      />
    </View>
  );
  return props.renderFrame ? props.renderFrame(queueMode ? null : filters.headerMenu, list) : list;
}
