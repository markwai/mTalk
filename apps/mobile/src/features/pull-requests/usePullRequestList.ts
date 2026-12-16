import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  editHeldPullRequestListEntries,
  pullRequestHostAnswer,
  pullRequestPendingEditsAtom,
  pullRequestPendingEditsFor,
} from "@t3tools/client-runtime/state/pull-requests";
import { RegistryContext, useAtomMount, useAtomSubscribe, useAtomValue } from "@effect/atom-react";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  PullRequestDiffStat,
  PullRequestListInput,
  PullRequestListResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { type M, getMessages, msg, useMessages } from "gt-react-native";
import { use, useMemo, useState } from "react";
import { environmentCatalog } from "../../connection/catalog";
import { workspaceConnections } from "../../state/workspace";
import {
  pullRequestIsAuthoredByViewer,
  sameGitHubGateEvidence,
  selectGateEntry,
} from "./reviewGateQueue";
import {
  composerPullRequests,
  recheckPullRequestPage,
  pullRequestListPagesFamily,
  pullRequestListPagesKey,
  pullRequestListStatsFamily,
} from "../../state/pull-requests";
import {
  appendPullRequestListPage,
  confirmedDraftOrCloseActionsAtom,
  mergeEnvironmentPullRequestPages,
  nextPullRequestListInput,
  patchPullRequestListEntry,
  pullRequestListHead,
  pullRequestListKey,
  readPullRequestStat,
  reconcileRecheckedPullRequests,
  replacePullRequestListHead,
  shownPullRequestListPages,
  scopedPullRequestListKey,
  withShownPullRequestStats,
  type EnvironmentPullRequestListEntry,
  type PullRequestListPages,
} from "./pullRequestList";

type ListTarget = { readonly environmentId: EnvironmentId; readonly input: PullRequestListInput };
type Read = <A>(atom: Atom.Atom<A>) => A;

/** The head the list query holds now, cached or answered. */
function currentHead(read: Read, target: ListTarget) {
  return AsyncResult.getOrElse(
    read(pullRequestHostAnswer(composerPullRequests.list(target))),
    () => null,
  );
}

function currentPages(read: Read, target: ListTarget): PullRequestListPages | null {
  return shownPullRequestListPages(
    read(pullRequestListPagesFamily(pullRequestListPagesKey(target))),
    currentHead(read, target),
  );
}

const sourcesFamily = Atom.family((key: string) => {
  const targets: readonly ListTarget[] = JSON.parse(key);
  return Atom.make((get) =>
    targets.map((target) => {
      const pages = currentPages(get, target);
      // Per-row edit atoms cost a key and a subscription each, so rows skip them while the
      // environment has no write in flight; this read still re-derives the list when one starts.
      const editing = get(pullRequestPendingEditsAtom(target.environmentId)).length > 0;
      return {
        target,
        result: get(composerPullRequests.list(target)),
        pages:
          pages === null
            ? null
            : {
                ...pages,
                entries: editHeldPullRequestListEntries(target.input, pages.entries, (entry) =>
                  editing ? get(pullRequestPendingEditsFor(target.environmentId, entry)) : [],
                ),
              },
        stats: get(pullRequestListStatsFamily(target.environmentId)),
      };
    }),
  );
});

function continuations(registry: AtomRegistry.AtomRegistry, targets: readonly ListTarget[]) {
  return targets.flatMap((target) => {
    const pages = currentPages((atom) => registry.get(atom), target);
    const input = pages && nextPullRequestListInput(pages, target.input);
    return pages && input ? [{ target, pages, input }] : [];
  });
}

async function loadNextPages(
  registry: AtomRegistry.AtomRegistry,
  targets: readonly ListTarget[],
  retry: boolean,
  signal: AbortSignal,
) {
  const m = await getMessages();
  const responses = await Promise.allSettled(
    continuations(registry, targets).map(async ({ target, pages, input }) => {
      const response = await executeAtomQuery(
        registry,
        pullRequestHostAnswer(composerPullRequests.list({ ...target, input })),
        {
          signal,
          refresh: retry,
          reportFailure: false,
        },
      );
      if (signal.aborted) return;
      // A complete head can retire this continuation while its request is in flight.
      const current = currentPages((atom) => registry.get(atom), target);
      if (!current || !nextPullRequestListInput(current, target.input)) return;
      if (response._tag === "Failure") throw squashAtomCommandFailure(response);
      const pagesAtom = pullRequestListPagesFamily(pullRequestListPagesKey(target));
      const next = appendPullRequestListPage(current, response.value, input);
      const sameAsSent =
        JSON.stringify(Object.entries(input.cursors ?? pages.nextCursors).sort()) ===
        JSON.stringify(Object.entries(next.nextCursors).sort());
      if (response.value.errors.length) {
        if (response.value.entries.length || !sameAsSent || next.truncated !== pages.truncated)
          registry.set(pagesAtom, next);
        throw new Error(response.value.errors.map((error) => error.message).join("\n"));
      }
      registry.set(pagesAtom, next);
      if (input.cursors && Object.keys(next.nextCursors).length && sameAsSent)
        throw new Error((await getMessages())(msg("Couldn't advance the list. Try again.")));
    }),
  );
  return requestErrors(responses, m);
}

async function refreshHeads(
  registry: AtomRegistry.AtomRegistry,
  targets: readonly ListTarget[],
  signal: AbortSignal,
) {
  const m = await getMessages();
  const responses = await Promise.allSettled(
    targets.map(async (target) => {
      await runAtomCommand(
        registry,
        composerPullRequests.invalidate,
        { environmentId: target.environmentId, input: {} },
        { reportFailure: false },
      );
      if (signal.aborted) return;
      const response = await executeAtomQuery(
        registry,
        pullRequestHostAnswer(composerPullRequests.list(target)),
        {
          refresh: true,
          signal,
          reportFailure: false,
        },
      );
      if (signal.aborted) return;
      if (response._tag === "Failure") throw squashAtomCommandFailure(response);
      registry.update(pullRequestListPagesFamily(pullRequestListPagesKey(target)), (previous) =>
        replacePullRequestListHead(previous, response.value),
      );
    }),
  );
  return requestErrors(responses, m);
}

// A copy must not join a pre-invalidation list request or consume a persisted page.
// Read only the owning project and follow its new cursors, independent of scroll position.
async function recheckProject(
  registry: AtomRegistry.AtomRegistry,
  requested: readonly EnvironmentPullRequestListEntry[],
  signal: AbortSignal,
  observe: (page: PullRequestListResult) => void,
) {
  const { environmentId, host } = requested[0]!;
  const projectIds = [...new Set(requested.map((entry) => entry.projectId))];
  const options = { signal, reportFailure: false };
  const invalidated = await runAtomCommand(
    registry,
    composerPullRequests.invalidate,
    { environmentId, input: {} },
    options,
  );
  if (invalidated._tag === "Failure") throw squashAtomCommandFailure(invalidated);
  const pending = new Set(requested.map(pullRequestListKey));
  const base = { state: "open", involvement: "authored", host, projectIds, limit: 100 } as const;
  let input: PullRequestListInput | null = base;
  let pages: PullRequestListPages | null = null;
  const seen = new Set<string>();
  while (input && !signal.aborted && pending.size) {
    const key = JSON.stringify(input);
    if (seen.has(key) || seen.size >= 10) throw new Error("Incomplete PR recheck");
    seen.add(key);
    const answer = await runAtomCommand(
      registry,
      recheckPullRequestPage,
      { environmentId, input },
      options,
    );
    if (answer._tag === "Failure") throw squashAtomCommandFailure(answer);
    const page = answer.value;
    if (!page.viewers[host] || (pages && pages.head.viewers[host] !== page.viewers[host]))
      throw new Error("PR recheck failed");
    observe(page);
    if (page.errors.length) throw new Error("PR recheck failed");
    for (const row of page.entries) pending.delete(pullRequestListKey(row));
    pages = pages
      ? appendPullRequestListPage(pages, page, input)
      : { ...pullRequestListHead(null, page), limit: base.limit };
    input = nextPullRequestListInput(pages, base);
  }
  if (!pages || signal.aborted) throw new Error("PR recheck cancelled");
  return pages;
}

async function revalidateGateCandidates(
  registry: AtomRegistry.AtomRegistry,
  targets: readonly ListTarget[],
  scopeKey: string,
  signal: AbortSignal,
  requested: readonly EnvironmentPullRequestListEntry[],
) {
  const owners = targets.flatMap((target) => {
    const rows = requested.filter((entry) => entry.environmentId === target.environmentId);
    return rows.length ? [{ target, rows }] : [];
  });
  // Keep each page's evidence even if the environment later disconnects or fails.
  // Only a complete recheck from the requested owner can supply a link.
  const observations: {
    environmentId: EnvironmentId;
    page: Pick<PullRequestListResult, "entries" | "viewers">;
  }[] = [];
  // A close can hide a row and a draft can finish before the last RPC returns.
  // Leave those PRs to the edit, even if the action came from a different machine.
  const edited = new Set<string>();
  const unsubscribe = targets.map(({ environmentId }) =>
    registry.subscribe(
      pullRequestPendingEditsAtom(environmentId),
      (edits) => {
        for (const { reference, state, isDraft } of edits) {
          if (reference.host && (isDraft || (state && state !== "open")))
            edited.add(pullRequestListKey({ ...reference, host: reference.host }));
        }
      },
      { immediate: true },
    ),
  );
  unsubscribe.push(
    registry.subscribe(
      confirmedDraftOrCloseActionsAtom,
      (actions) => {
        for (const { key } of actions) edited.add(key);
      },
      { immediate: true },
    ),
  );
  let results;
  try {
    results = await Promise.allSettled(
      owners.map(({ target, rows }) =>
        recheckProject(registry, rows, signal, (page) =>
          observations.push({ environmentId: target.environmentId, page }),
        ),
      ),
    );
  } finally {
    for (const stop of unsubscribe) stop();
  }
  const accepted = [];
  const errors = [];
  for (const [index, answer] of results.entries()) {
    const { target, rows } = owners[index]!;
    if (answer.status === "rejected") {
      errors.push({ environmentId: target.environmentId });
      continue;
    }
    if (signal.aborted) continue;
    const pages = currentPages((atom) => registry.get(atom), target);
    const host = rows[0]!.host;
    const direct = answer.value;
    if (!pages || pages.head.viewers[host] !== direct.head.viewers[host]) continue;
    const unchanged = rows.filter((row) => !edited.has(pullRequestListKey(row)));
    const reconciled = reconcileRecheckedPullRequests(pages, unchanged, direct.entries);
    registry.set(pullRequestListPagesFamily(pullRequestListPagesKey(target)), reconciled.pages);
    accepted.push({
      environmentId: target.environmentId,
      pages: { ...direct, entries: reconciled.accepted },
    });
  }
  const fresh = mergeEnvironmentPullRequestPages(accepted);
  // Only connected environments can contribute their cached display rows.
  const connected = new Set(
    registry
      .get(workspaceConnections.environmentsAtom)
      .filter((environment) => environment.connectionState === "connected")
      .map((environment) => environment.environmentId),
  );
  for (const { target, pages } of registry.get(sourcesFamily(scopeKey))) {
    if (pages && connected.has(target.environmentId))
      observations.push({
        environmentId: target.environmentId,
        page: { viewers: pages.head.viewers, entries: pages.entries },
      });
  }
  const candidates = new Map(
    fresh.entries.map((entry) => [
      pullRequestListKey(entry),
      [entry] as [EnvironmentPullRequestListEntry, ...EnvironmentPullRequestListEntry[]],
    ]),
  );
  for (const { environmentId, page } of observations) {
    for (const row of page.entries) {
      const group = candidates.get(pullRequestListKey(row));
      if (
        !group ||
        group[0].environmentId === environmentId ||
        !pullRequestIsAuthoredByViewer(row, page.viewers)
      )
        continue;
      group.push({ ...row, environmentId });
    }
  }
  const now = Date.now();
  const entries = [...candidates.values()].flatMap((group) => {
    const owner = group[0];
    if (!connected.has(owner.environmentId)) return [];
    const selected = selectGateEntry(group, now);
    return sameGitHubGateEvidence(owner, selected) &&
      owner.reviewGate?.state === selected.reviewGate?.state
      ? [owner]
      : [];
  });
  return { entries, viewers: fresh.viewers, errors };
}

// One load of each kind per list scope. The atoms are not kept alive, so leaving a scope (a
// filter change, unmount) interrupts its load and aborts the requests.
const pageLoadFamily = Atom.family((scopeKey: string) => {
  const targets: readonly ListTarget[] = JSON.parse(scopeKey);
  return Atom.fn((retry: boolean, get) =>
    Effect.promise((signal) => loadNextPages(get.registry, targets, retry, signal)),
  );
});
const refreshLoadFamily = Atom.family((scopeKey: string) => {
  const targets: readonly ListTarget[] = JSON.parse(scopeKey);
  return Atom.fn((_: void, get) =>
    Effect.promise((signal) => refreshHeads(get.registry, targets, signal)),
  );
});

// Changes when any of the scope's environments brings up a new session.
const sessionsFamily = Atom.family((scopeKey: string) =>
  Atom.make((get) =>
    (JSON.parse(scopeKey) as readonly ListTarget[])
      .map(({ environmentId }) => get(environmentCatalog.sessionGenerationAtom(environmentId)))
      .join(),
  ),
);

const settledError = (result: AsyncResult.AsyncResult<string | null, never>) =>
  AsyncResult.isSuccess(result) && !result.waiting ? result.value : null;

export function usePullRequestList(targets: readonly ListTarget[]) {
  const messages = useMessages();
  const registry = use(RegistryContext);
  const scopeKey = JSON.stringify(targets);
  const sources = useAtomValue(sourcesFamily(scopeKey));
  const pageAtom = pageLoadFamily(scopeKey);
  const refreshAtom = refreshLoadFamily(scopeKey);
  const page = useAtomValue(pageAtom);
  const refresh = useAtomValue(refreshAtom);
  const loadError = settledError(page);

  // A page or refresh asked for while an environment was unreachable fails at once, and its
  // error stops loading on scroll. Once it is back, ask for the page again; a refresh's error is
  // stale by then because the list queries re-run on reconnect.
  // A listener alone does not compute the atom, so nothing would follow the connections.
  useAtomMount(sessionsFamily(scopeKey));
  useAtomSubscribe(sessionsFamily(scopeKey), () => {
    const pageResult = registry.get(pageAtom);
    const refreshResult = registry.get(refreshAtom);
    if (settledError(refreshResult) !== null) registry.set(refreshAtom, Atom.Reset);
    else if (settledError(pageResult) !== null && !refreshResult.waiting)
      registry.set(pageAtom, true);
  });

  // Read from the registry, not the render: a second onEndReached before React re-renders must
  // see the load the first one started.
  const loadMore = (retry = false) => {
    const pageResult = registry.get(pageAtom);
    const refreshResult = registry.get(refreshAtom);
    if (pageResult.waiting || refreshResult.waiting) return;
    if (!retry && settledError(pageResult)) return;
    if (!continuations(registry, targets).length) return;
    registry.set(refreshAtom, Atom.Reset);
    registry.set(pageAtom, retry);
  };

  const onRefresh = () => {
    if (!targets.length || registry.get(refreshAtom).waiting) return;
    registry.set(pageAtom, Atom.Reset);
    registry.set(refreshAtom, undefined);
  };

  const revalidate = (signal: AbortSignal, requested: readonly EnvironmentPullRequestListEntry[]) =>
    revalidateGateCandidates(registry, targets, scopeKey, signal, requested);

  const data = useMemo(
    () =>
      mergeEnvironmentPullRequestPages(
        sources.flatMap(({ target, pages, stats }) =>
          pages
            ? [
                {
                  environmentId: target.environmentId,
                  pages: {
                    ...pages,
                    entries: pages.entries.map((entry) => {
                      const stat = readPullRequestStat(stats.stats, entry);
                      return stat
                        ? { ...entry, additions: stat.additions, deletions: stat.deletions }
                        : entry;
                    }),
                  },
                },
              ]
            : [],
        ),
      ),
    [sources],
  );
  const [visible, setVisible] = useState<{
    key: string;
    rows: readonly EnvironmentPullRequestListEntry[];
  }>({ key: scopeKey, rows: [] });
  const onViewableItemsChanged = ({
    viewableItems,
  }: {
    viewableItems: readonly { item: EnvironmentPullRequestListEntry; isViewable: boolean }[];
  }) => {
    const rows = viewableItems.filter((token) => token.isViewable).map((token) => token.item);
    setVisible((previous) =>
      previous.key === scopeKey &&
      previous.rows.map(scopedPullRequestListKey).join() ===
        rows.map(scopedPullRequestListKey).join()
        ? previous
        : { key: scopeKey, rows },
    );
  };
  const visibleRows =
    visible.key === scopeKey && visible.rows.length ? visible.rows : data.entries.slice(0, 8);
  // Visible rows carry the cached-answer overlay below. Decide which still need stats on the rows
  // without it, so a cached answer shown offline does not unmount the query that holds it.
  const withoutCachedOverlay = new Map(
    data.entries.map((row) => [scopedPullRequestListKey(row), row]),
  );
  const statsKey = JSON.stringify(
    targets.flatMap(({ environmentId }) => {
      const refs = visibleRows
        .filter((row) => {
          const base = withoutCachedOverlay.get(scopedPullRequestListKey(row)) ?? row;
          return row.environmentId === environmentId && base.additions + base.deletions === 0;
        })
        .map(({ projectId, host, repository, number }) => ({
          projectId,
          host,
          repository,
          number,
        }));
      return refs.length ? [{ environmentId, input: { refs } }] : [];
    }),
  );
  const statsAtom = useMemo(() => {
    const queries: readonly Parameters<typeof composerPullRequests.listStats>[0][] =
      JSON.parse(statsKey);
    return Atom.make((get) =>
      queries.map((target) => ({
        environmentId: target.environmentId,
        result: get(composerPullRequests.listStats(target)),
      })),
    );
  }, [statsKey]);
  const counts = useAtomValue(statsAtom);
  // Server answers land in pullRequestListStatsFamily; these cover a cached answer, which is
  // all an offline environment has. Scrolling makes a new stats query, which has no answer until
  // its cached rows load, so each environment keeps the answer it showed until the new one lands.
  const [shown, setShown] = useState({ counts, answers: answeredStats(counts, []) });
  if (shown.counts !== counts) setShown({ counts, answers: answeredStats(counts, shown.answers) });
  const entries = useMemo(
    () => withShownPullRequestStats(data.entries, shown.answers),
    [data.entries, shown.answers],
  );

  const updateEntry = (
    entry: EnvironmentPullRequestListEntry,
    patch: Partial<EnvironmentPullRequestListEntry>,
  ) => {
    const target = targets.find((target) => target.environmentId === entry.environmentId);
    if (!target) return;
    const pagesAtom = pullRequestListPagesFamily(pullRequestListPagesKey(target));
    const read = <A>(atom: Atom.Atom<A>) => registry.get(atom);
    const patched = patchPullRequestListEntry(
      read(pagesAtom),
      currentHead(read, target),
      entry,
      patch,
      Date.now(),
    );
    if (patched) registry.set(pagesAtom, patched);
    registry.refresh(composerPullRequests.list(target));
  };
  const errors = useMemo(
    () =>
      sources.flatMap(({ target, result }) => {
        if (result._tag !== "Failure") return [];
        const cause = Cause.squash(result.cause);
        return [
          {
            environmentId: target.environmentId,
            projectTitle: "",
            message:
              cause instanceof Error
                ? (errorDisplayMessage(cause, messages) ?? cause.message)
                : messages(msg("Couldn't load pull requests.")),
          },
        ];
      }),
    [sources, messages],
  );
  const answeredHeads = useMemo(
    () =>
      sources.flatMap(({ target, result, pages }) =>
        pages === null || result._tag === "Failure"
          ? []
          : [
              {
                environmentId: target.environmentId,
                projectId: target.input.projectId,
                projectIds: target.input.projectIds,
                head: pages.head,
              },
            ],
      ),
    [sources],
  );
  const listing = useMemo(
    () => ({ ...data, entries, errors: [...data.errors, ...errors] }),
    [data, entries, errors],
  );
  return {
    data: listing,
    entries,
    answeredHeads,
    error: errors.map((error) => error.message).join("\n") || null,
    isPending: sources.some(({ result }) => result.waiting) && !data.entries.length,
    continued: data.continued,
    loadMore,
    onRefresh,
    revalidate,
    onViewableItemsChanged,
    updateEntry,
    refreshing: refresh.waiting,
    loadingMore: page.waiting,
    loadMoreError: loadError,
    hasMore: sources.some(
      ({ pages, target }) => pages && nextPullRequestListInput(pages, target.input),
    ),
  };
}

function requestErrors(results: readonly PromiseSettledResult<unknown>[], m: M) {
  return (
    results
      .flatMap((result) =>
        result.status === "rejected"
          ? [
              result.reason instanceof Error
                ? (errorDisplayMessage(result.reason, m) ?? result.reason.message)
                : m(msg("Couldn't load pull requests.")),
            ]
          : [],
      )
      .join("\n") || null
  );
}

type StatsAnswer = {
  readonly environmentId: EnvironmentId;
  readonly stats: readonly PullRequestDiffStat[];
};

/** Each environment's newest stats answer, or the one it had while its query has none. */
function answeredStats(
  counts: readonly {
    readonly environmentId: EnvironmentId;
    readonly result: AsyncResult.AsyncResult<
      { readonly stats: readonly PullRequestDiffStat[] },
      unknown
    >;
  }[],
  previous: readonly StatsAnswer[],
): readonly StatsAnswer[] {
  const next = counts.flatMap(({ environmentId, result }) => {
    const kept = previous.find((answer) => answer.environmentId === environmentId);
    if (!AsyncResult.isSuccess(result)) return kept ? [kept] : [];
    return kept?.stats === result.value.stats
      ? [kept]
      : [{ environmentId, stats: result.value.stats }];
  });
  return next.length === previous.length &&
    next.every((answer, index) => answer === previous[index])
    ? previous
    : next;
}
