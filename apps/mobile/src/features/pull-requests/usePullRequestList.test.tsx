import { pullRequestPendingEditsAtom } from "@t3tools/client-runtime/state/pull-requests";
import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type PullRequestListInput,
  type PullRequestListResult,
} from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

type ListOverride = (
  input: PullRequestListInput,
  environmentId: string,
) => Partial<PullRequestListResult> | Promise<Partial<PullRequestListResult>>;
const mocks = vi.hoisted(() => ({
  failPage: false,
  failInvalidate: false,
  disconnected: "",
  onList: null as ListOverride | null,
  detail: vi.fn<() => Promise<unknown>>(),
  confirm: null as (() => void) | null,
}));

function listedEntry(number: number) {
  return {
    number,
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId: "project" as PullRequestListResult["entries"][number]["projectId"],
    projectTitle: "Project",
    repository: "org/repo",
    title: `Change ${number}`,
    url: `https://github.com/org/repo/pull/${number}`,
    author: { login: "markwai", name: null, avatarUrl: null },
    headBranch: `change-${number}`,
    baseBranch: "main",
    state: "open" as const,
    isDraft: false,
    mergeability: "mergeable" as const,
    additions: 1,
    deletions: 0,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-11T00:00:00Z",
    observedAt: number,
    viewerReviewRequested: false,
    labels: [],
  };
}

vi.mock("../../components/ui/Dialog", () => ({
  alert: (_title: string, _body: string, buttons?: { onPress?: () => void }[]) => {
    mocks.confirm = buttons?.[1]?.onPress ?? null;
  },
}));
vi.mock("../layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => null,
}));
vi.mock("../layout/useOpenWorkspaceDetail", () => ({ useOpenWorkspaceDetail: () => null }));
vi.mock("../../lib/openExternalUrl", () => ({}));
vi.mock("./pullRequestLink", () => ({}));

vi.mock("../../state/workspace", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    workspaceConnections: {
      environmentsAtom: Atom.make(() =>
        ["healthy", "first", "slow"].map((environmentId) => ({
          environmentId,
          connectionState: environmentId === mocks.disconnected ? "disconnected" : "connected",
        })),
      ),
    },
  };
});

vi.mock("../../connection/catalog", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentCatalog: {
      sessionGenerationAtom: Atom.family((_environmentId: string) => Atom.make(0)),
    },
  };
});

vi.mock("../../state/pull-requests", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  const Schema = await import("effect/Schema");
  class PullRequestListTestError extends Schema.TaggedError<PullRequestListTestError>()(
    "PullRequestListTestError",
    { message: Schema.String },
  ) {}
  const page = (nextCursors: PullRequestListResult["nextCursors"]): PullRequestListResult => ({
    entries: [],
    nextCursors,
    truncated: false,
    viewers: {},
    providers: [],
    errors: [],
  });
  const list = Atom.family((key: string) => {
    const target: { environmentId: string; input: PullRequestListInput } = JSON.parse(key);
    const response = page(target.input.cursors ? {} : { "github.com org/repo": "next" });
    return Atom.make(
      Effect.suspend(() => {
        if (target.environmentId === "offline")
          return Effect.fail(
            new PullRequestListTestError({ message: "Environment is not connected." }),
          );
        if (target.input.cursors && mocks.failPage)
          return Effect.fail(new PullRequestListTestError({ message: "Page failed." }));
        const answer = mocks.onList?.(target.input, target.environmentId);
        const merge = (patch: Partial<PullRequestListResult>) => ({ ...page({}), ...patch });
        return answer instanceof Promise
          ? Effect.promise(() => answer.then(merge))
          : Effect.succeed(answer ? merge(answer) : response);
      }),
    );
  });
  const { EMPTY_PULL_REQUEST_STATS_CACHE, pullRequestListHead } = await import("./pullRequestList");
  const pages = Atom.family((_key: string) =>
    Atom.make<ReturnType<typeof pullRequestListHead> | null>(null),
  );
  return {
    pullRequestListPagesKey: (target: unknown) => JSON.stringify(target),
    pullRequestListPagesFamily: pages,
    pullRequestListStatsFamily: Atom.family(() => Atom.make(EMPTY_PULL_REQUEST_STATS_CACHE)),
    recheckPullRequestPage: {
      run: (_registry: unknown, target: { input: PullRequestListInput; environmentId: string }) =>
        Effect.promise(async () => ({
          ...page({}),
          ...(await mocks.onList?.(target.input, target.environmentId)),
        })),
    },
    composerPullRequests: {
      detail: () => Atom.make(Effect.promise(() => mocks.detail())),
      runAction: { permissionAtom: Atom.family(() => Atom.make(true)), run: () => Effect.void },
      list: (target: unknown) => list(JSON.stringify(target)),
      listStats: Atom.family(() => Atom.make(AsyncResult.success({ stats: [] }))),
      invalidate: {
        run: () =>
          mocks.failInvalidate
            ? Effect.fail(new PullRequestListTestError({ message: "invalidate failed" }))
            : Effect.void,
      },
    },
  };
});

import { composerPullRequests } from "../../state/pull-requests";
import { usePullRequestList } from "./usePullRequestList";
import { usePullRequestListActions } from "./usePullRequestListActions";

function setup(ids: readonly string[], onList: ListOverride | null = null) {
  mocks.failPage = false;
  mocks.failInvalidate = false;
  mocks.disconnected = "";
  mocks.onList = onList;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const registry = AtomRegistry.make();
  const targets = ids.map((id) => ({
    environmentId: EnvironmentId.make(id),
    input: { state: "open" as const },
  }));
  let latest: ReturnType<typeof usePullRequestList>;
  let menu: ReturnType<typeof usePullRequestListActions>;
  function Probe() {
    const result = usePullRequestList(targets);
    const actions = usePullRequestListActions(
      targets.map((target) => target.environmentId),
      result.updateEntry,
    );
    useLayoutEffect(() => {
      menu = actions;
      latest = result;
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => {
    root.render(
      <RegistryContext.Provider value={registry}>
        <Probe />
      </RegistryContext.Provider>,
    );
  });
  return {
    registry,
    refreshHead: () => registry.refresh(composerPullRequests.list(targets[0]!)),
    get menu() {
      return menu;
    },
    get latest() {
      return latest;
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
    },
  };
}

it("keeps a refresh failure in the source errors and allows healthy pagination", async () => {
  using probe = setup(["healthy", "offline"]);
  await act(async () => probe.latest.onRefresh());
  expect(probe.latest.data.errors.map((error) => error.message)).toEqual([
    "Environment is not connected.",
  ]);
  expect(probe.latest.refreshing).toBe(false);
  expect(probe.latest.loadMoreError).toBeNull();

  await act(async () => probe.latest.loadMore());
  expect(probe.latest.continued).toBe(true);
  expect(probe.latest.hasMore).toBe(false);
  expect(probe.latest.loadMoreError).toBeNull();
});

it("keeps load-more failures retryable", async () => {
  using probe = setup(["healthy"]);
  await act(async () => probe.latest.onRefresh());
  mocks.failPage = true;
  await act(async () => probe.latest.loadMore());
  expect(probe.latest.loadMoreError).toBe("Page failed.");
  expect(probe.latest.hasMore).toBe(true);
  expect(probe.latest.continued).toBe(false);

  mocks.failPage = false;
  await act(async () => probe.latest.loadMore(true));
  expect(probe.latest.loadMoreError).toBeNull();
  expect(probe.latest.hasMore).toBe(false);
  expect(probe.latest.continued).toBe(true);
});

it("rechecks from page one and reconciles only the requested rows across loaded pages", async () => {
  const otherProject = {
    ...listedEntry(4),
    projectId: ProjectId.make("other"),
    repository: "org/other",
  };
  const ready = (number: number) => ({
    ...listedEntry(number),
    reviewGate: { state: "ready" as const, snapshotAt: "2026-12-11T00:00:00Z" },
  });
  const waiting = (number: number) => ({
    ...listedEntry(number),
    reviewGate: { state: "waiting" as const, snapshotAt: "2026-12-11T00:01:00Z" },
  });
  const cursors: (string | undefined)[] = [];
  using probe = setup(["healthy", "offline"], (input) => {
    const cursor = input.cursors?.["github.com org/repo"];
    if (input.projectIds) cursors.push(cursor);
    const nextCursors: PullRequestListResult["nextCursors"] = cursor
      ? {}
      : { "github.com org/repo": "next" };
    return {
      viewers: { "github.com": "markwai" },
      entries: input.projectIds
        ? cursor
          ? [waiting(2)]
          : [waiting(1), listedEntry(5)]
        : cursor
          ? [ready(2), ready(3), listedEntry(6)]
          : [ready(1), otherProject],
      nextCursors,
    };
  });
  await act(async () => probe.latest.loadMore());
  expect(probe.latest.hasMore).toBe(false);
  const loaded = probe.latest.entries.filter((entry) => entry.reviewGate?.state === "ready");
  expect(loaded).toHaveLength(3);
  await act(async () => {
    const fresh = await probe.latest.revalidate(new AbortController().signal, loaded);
    expect(fresh.errors).toEqual([]);
    expect(fresh.entries.map((entry) => entry.number)).toEqual([1, 2]);
  });
  expect(cursors).toEqual([undefined, "next"]);
  const displayed = () =>
    probe.latest.entries.map((entry) => [entry.number, entry.reviewGate?.state]);
  const reconciled = displayed();
  expect(reconciled).toEqual([
    [1, "waiting"],
    [4, undefined],
    [2, "waiting"],
    [6, undefined],
  ]);
  expect(probe.latest.hasMore).toBe(false);
  mocks.failInvalidate = true;
  await act(async () => {
    const failed = await probe.latest.revalidate(new AbortController().signal, loaded);
    expect(failed.entries).toEqual([]);
    expect(failed.errors).toEqual([{ environmentId: "healthy" }]);
  });
  expect(cursors).toHaveLength(2);
  expect(displayed()).toEqual(reconciled);
});

it("a sibling can veto stale readiness but cannot supply a link to Copy", async () => {
  const viewers = { "github.com": "markwai" };
  const passing = { ...listedEntry(1), checksState: "passing" as const };
  using probe = setup(["first", "slow"], (input, owner) => ({
    viewers,
    entries: [
      owner === "first"
        ? { ...passing, checksState: "pending" as const, observedAt: 3 }
        : { ...passing, observedAt: input.projectIds ? 2 : 1 },
    ],
  }));
  await act(async () => {
    const recheck = await probe.latest.revalidate(
      new AbortController().signal,
      probe.latest.entries.filter((row) => row.environmentId === "slow"),
    );
    expect(recheck.entries).toEqual([]);
    expect(recheck.errors).toEqual([]);
  });
});

const passing = (number: number) => ({
  ...listedEntry(number),
  repository: "hamminghq/signalspace",
  headSha: "a".repeat(40),
  checksState: "passing" as const,
  gateOpinion: "none" as const,
  reviewGate: { state: "ready" as const, snapshotAt: "2026-12-11T00:00:00Z" },
});

it.each(["success", "failure", "disconnect", "partial"])(
  "uses undisplayed sibling replies only as vetoes on later page %s",
  async (outcome) => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-11T00:10:00Z"));
    const viewers = { "github.com": "markwai" };
    const slow = Promise.withResolvers<Partial<PullRequestListResult>>();
    const started = Promise.withResolvers<void>();
    using probe = setup(["first", "slow"], (input, owner) => {
      if (owner === "first") return { viewers, entries: [passing(1), passing(3), passing(4)] };
      if (!input.projectIds) return { viewers, entries: [passing(2)] };
      if (!input.cursors)
        return {
          viewers,
          entries: [
            ...(outcome === "partial"
              ? []
              : [{ ...passing(1), checksState: "pending" as const, observedAt: 4 }]),
            { ...passing(3), title: "Sibling title", observedAt: 5 },
            {
              ...passing(4),
              observedAt: 1,
              checksState: "pending",
              reviewGate: { state: "waiting", snapshotAt: "2026-12-11T00:01:00Z" },
            },
          ],
          nextCursors: { repo: "next" },
        };
      started.resolve();
      return slow.promise;
    });
    await act(async () => {
      const recheck = probe.latest.revalidate(new AbortController().signal, probe.latest.entries);
      await started.promise;
      const failed = outcome !== "success";
      if (outcome === "disconnect") mocks.disconnected = "slow";
      slow.resolve({
        viewers,
        entries:
          outcome === "partial"
            ? [passing(2), { ...passing(1), checksState: "pending", observedAt: 4 }]
            : [passing(2)],
        errors: failed
          ? [
              {
                projectId: passing(2).projectId,
                projectTitle: "Project",
                message: "Offline",
              },
            ]
          : [],
      });
      const fresh = await recheck;
      expect(fresh.errors).toEqual(failed ? [{ environmentId: "slow" }] : []);
      expect(fresh.entries.map((row) => [row.environmentId, row.title])).toEqual([
        ["first", "Change 3"],
        ...(failed ? [] : [["slow", "Change 2"]]),
      ]);
    });
    expect(probe.latest.entries.filter((row) => row.environmentId === "slow")).toHaveLength(1);
  },
);

it.each(["draft", "close"])(
  "withholds a confirmed %s while the list menu is still checking permissions",
  async (action) => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-11T00:10:00Z"));
    const page = {
      viewers: { "github.com": "markwai" },
      entries: [passing(1), passing(2)],
    };
    const detail = Promise.withResolvers<unknown>();
    const pending = Promise.withResolvers<Partial<PullRequestListResult>>();
    mocks.detail.mockReset().mockReturnValue(detail.promise);
    using probe = setup(["first"], (input) => (input.projectIds ? pending.promise : page));
    const recheck = () =>
      probe.latest.revalidate(new AbortController().signal, probe.latest.entries);
    const row = probe.latest.entries[0]!;
    probe.menu.select(row, action);
    expect(probe.menu.busyKey).toBeNull();
    const earlier = recheck();
    await act(async () => mocks.confirm!());
    expect(probe.menu.busyKey).not.toBeNull();
    expect(mocks.detail).toHaveBeenCalled();
    await act(async () => {
      pending.resolve(page);
      for (const result of [await earlier, await recheck()])
        expect(result.entries.map((entry) => entry.number)).toEqual([2]);
    });
    // A denied action must not leave the next Copy blocked.
    await act(async () => {
      detail.resolve({ capabilities: { actions: [] } });
    });
    expect(probe.menu.busyKey).toBeNull();
    await act(async () => {
      expect((await recheck()).entries.map((entry) => entry.number)).toEqual([1, 2]);
    });
  },
);

it("remembers a sibling draft already pending when Copy starts", async () => {
  const viewers = { "github.com": "markwai" };
  const row = passing(1);
  const sibling = pullRequestPendingEditsAtom(EnvironmentId.make("slow"));
  using probe = setup(["first", "slow"], (_, owner) => ({
    viewers,
    entries: owner === "first" ? [row, passing(2)] : [],
  }));
  await act(async () => {
    probe.registry.set(sibling, [{ reference: row, isDraft: true }]);
  });
  expect(probe.latest.entries.map((entry) => entry.number)).toEqual([1, 2]);
  await act(async () => {
    const recheck = probe.latest.revalidate(new AbortController().signal, probe.latest.entries);
    probe.registry.set(sibling, []);
    expect((await recheck).entries.map((entry) => entry.number)).toEqual([2]);
  });
});

it.each(["waiting", "draft", "closed", "settled draft"])(
  "withholds a link when the owner changes to %s while another machine finishes",
  async (change) => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-11T00:10:00Z"));
    const viewers = { "github.com": "markwai" };
    const ready = passing(1);
    const other = { ...ready, number: 2 };
    let head: PullRequestListResult["entries"] = [ready];
    const slow = Promise.withResolvers<Partial<PullRequestListResult>>();
    const started = Promise.withResolvers<void>();
    using probe = setup(["first", "slow"], (input, owner) => {
      if (owner === "first")
        return { viewers, entries: input.projectIds ? [{ ...ready, observedAt: 3 }] : head };
      if (!input.projectIds) return { viewers, entries: [other] };
      started.resolve();
      return slow.promise;
    });
    let recheck: ReturnType<typeof probe.latest.revalidate>;
    await act(async () => {
      recheck = probe.latest.revalidate(new AbortController().signal, probe.latest.entries);
      await started.promise;
    });
    await act(async () => {
      if (change === "waiting") {
        head = [
          {
            ...ready,
            observedAt: 2,
            checksState: "pending",
            reviewGate: { state: "waiting", snapshotAt: "2026-12-11T00:01:00Z" },
          },
        ];
        probe.refreshHead();
      } else {
        probe.registry.set(pullRequestPendingEditsAtom(EnvironmentId.make("first")), [
          change === "closed"
            ? { reference: ready, state: "closed" }
            : { reference: ready, isDraft: true },
        ]);
      }
    });
    const shown = () => probe.latest.entries.find((row) => row.number === 1);
    if (change === "settled draft") {
      await act(async () => {
        head = [{ ...ready, isDraft: true }];
        probe.refreshHead();
        probe.registry.set(pullRequestPendingEditsAtom(EnvironmentId.make("first")), []);
      });
    }
    if (change.endsWith("draft")) expect(shown()?.isDraft).toBe(true);
    if (change === "closed") expect(shown()).toBeUndefined();
    await act(async () => {
      slow.resolve({ viewers, entries: [other] });
      expect((await recheck).entries.map((row) => row.number)).toEqual([2]);
    });
    if (change.endsWith("draft")) expect(shown()?.isDraft).toBe(true);
    if (change === "waiting")
      expect(shown()).toMatchObject({ checksState: "passing", reviewGate: { state: "waiting" } });
  },
);

it.each(["loaded", "in flight"])(
  "respects a complete head during Copy with a continuation %s",
  async (continuation) => {
    const viewers = { "github.com": "markwai" };
    const firstPage = Array.from({ length: 30 }, (_, index) => listedEntry(index + 1));
    const removed = listedEntry(31);
    const other = listedEntry(32);
    const slow = Promise.withResolvers<Partial<PullRequestListResult>>();
    const started = Promise.withResolvers<void>();
    const page = Promise.withResolvers<Partial<PullRequestListResult>>();
    let complete = false;
    using probe = setup(["first", "slow"], (input, owner) => {
      if (owner === "slow") {
        if (!input.projectIds) return { viewers, entries: [other] };
        started.resolve();
        return slow.promise;
      }
      if (input.projectIds) return { viewers, entries: [removed] };
      if (input.cursors) return page.promise;
      const nextCursors: PullRequestListResult["nextCursors"] = complete ? {} : { repo: "next" };
      return { viewers, entries: firstPage, nextCursors };
    });
    if (continuation === "loaded") page.resolve({ viewers, entries: [removed] });
    await act(async () => probe.latest.loadMore());
    expect(probe.latest.loadingMore).toBe(continuation === "in flight");
    const requested = probe.latest.entries.filter((row) => row.number >= 31);
    expect(requested).toHaveLength(continuation === "loaded" ? 2 : 1);
    let recheck: ReturnType<typeof probe.latest.revalidate>;
    await act(async () => {
      recheck = probe.latest.revalidate(new AbortController().signal, requested);
      await started.promise;
    });
    complete = true;
    await act(async () => probe.refreshHead());
    await act(async () => {
      page.resolve({ viewers, entries: [removed] });
    });
    await act(async () => {
      slow.resolve({ viewers, entries: [other] });
      const fresh = await recheck;
      expect(fresh.entries.map((row) => row.number)).toEqual([32]);
    });
    expect(probe.latest.entries.filter((row) => row.environmentId === "first")).toHaveLength(30);
    expect(probe.latest.continued).toBe(false);
    expect(probe.latest.hasMore).toBe(false);
  },
);

it.each(["pending", "newer revision", "newer passing", "removed", "viewer changed"])(
  "withholds a superseded recheck while another owner finishes (%s)",
  async (change) => {
    const viewers = { "github.com": "markwai" };
    const passing = { ...listedEntry(1), checksState: "passing" as const };
    const other = listedEntry(2);
    const slow = Promise.withResolvers<Partial<PullRequestListResult>>();
    const started = Promise.withResolvers<void>();
    let head: Partial<PullRequestListResult> = { viewers, entries: [passing] };
    using probe = setup(["first", "slow"], (input, owner) => {
      if (!input.projectIds) return owner === "slow" ? { viewers, entries: [other] } : head;
      if (owner === "slow") {
        started.resolve();
        return slow.promise;
      }
      return { viewers, entries: [{ ...passing, observedAt: 2 }] };
    });
    const current = {
      ...passing,
      checksState:
        change === "pending" || change === "newer revision"
          ? ("pending" as const)
          : passing.checksState,
      updatedAt: change === "newer revision" ? "2026-12-11T00:01:00Z" : passing.updatedAt,
      observedAt: change === "viewer changed" || change === "newer revision" ? 1 : 3,
    };
    let recheck: ReturnType<typeof probe.latest.revalidate>;
    await act(async () => {
      recheck = probe.latest.revalidate(new AbortController().signal, probe.latest.entries);
      await started.promise;
    });
    await act(async () => {
      head = {
        viewers: change === "viewer changed" ? { "github.com": "other" } : viewers,
        entries: change === "removed" ? [] : [current],
      };
      probe.refreshHead();
      slow.resolve({ viewers, entries: [{ ...other, observedAt: 4 }] });
      const fresh = await recheck;
      expect(fresh.errors).toEqual([]);
      expect(fresh.entries.map((row) => [row.environmentId, row.observedAt])).toEqual([
        ["slow", 4],
      ]);
    });
    expect(probe.latest.entries.filter((row) => row.environmentId === "first")).toEqual(
      change === "removed" ? [] : [{ ...current, environmentId: "first" }],
    );
  },
);

it.each(["refreshHead", "onRefresh"] as const)(
  "keeps a newer recheck when a delayed first page changes list membership (%s)",
  async (refresh) => {
    const viewers = { "github.com": "markwai" };
    const passing = { ...listedEntry(1), checksState: "passing" as const };
    const pending = { ...passing, checksState: "pending" as const, observedAt: 3 };
    const delayed = Promise.withResolvers<Partial<PullRequestListResult>>();
    let refreshing = false;
    using probe = setup(["healthy"], (input) => {
      if (input.projectIds) return { viewers, entries: [pending] };
      return refreshing ? delayed.promise : { viewers, entries: [passing, listedEntry(2)] };
    });
    const requested = probe.latest.entries.slice(0, 1);
    refreshing = true;
    await act(async () => {
      if (refresh === "refreshHead") probe.refreshHead();
      else probe.latest.onRefresh();
    });
    await act(async () => {
      await probe.latest.revalidate(new AbortController().signal, requested);
    });
    expect(probe.latest.entries[0]?.checksState).toBe("pending");
    await act(async () => {
      delayed.resolve({ viewers, entries: [listedEntry(4), { ...passing, observedAt: 2 }] });
    });
    expect(probe.latest.entries.map((row) => [row.number, row.checksState])).toEqual([
      [4, undefined],
      [1, "pending"],
    ]);
  },
);

it("reports a failed first page or stuck cursor instead of accepting partial rows", async () => {
  const row = listedEntry(1);
  let stalled = false;
  using probe = setup(["healthy"], (input) => ({
    entries: [row],
    viewers: { "github.com": "markwai" },
    errors:
      stalled || !input.projectIds
        ? []
        : [{ projectId: row.projectId, projectTitle: "Project", message: "Unavailable" }],
    nextCursors: { "github.com org/repo": "stuck" },
  }));
  for (const number of [1, 2]) {
    stalled = number === 2;
    await act(async () => {
      const fresh = await probe.latest.revalidate(new AbortController().signal, [
        { ...row, number, environmentId: EnvironmentId.make("healthy") },
      ]);
      expect(fresh.errors).toEqual([{ environmentId: "healthy" }]);
      expect(fresh.entries).toEqual([]);
    });
  }
});
