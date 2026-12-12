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
) => Partial<PullRequestListResult> | Promise<Partial<PullRequestListResult>>;
const mocks = vi.hoisted(() => ({
  failPage: false,
  failInvalidate: false,
  onList: null as ListOverride | null,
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
        const answer = mocks.onList?.(target.input);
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
      run: (_registry: unknown, target: { input: PullRequestListInput }) =>
        Effect.promise(async () => ({ ...page({}), ...(await mocks.onList?.(target.input)) })),
    },
    composerPullRequests: {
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

function setup(ids: readonly string[], onList: ListOverride | null = null) {
  mocks.failPage = false;
  mocks.failInvalidate = false;
  mocks.onList = onList;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const registry = AtomRegistry.make();
  const targets = ids.map((id) => ({
    environmentId: EnvironmentId.make(id),
    input: { state: "open" as const },
  }));
  let latest: ReturnType<typeof usePullRequestList>;
  function Probe() {
    const result = usePullRequestList(targets);
    useLayoutEffect(() => {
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
    refreshHead: () => registry.refresh(composerPullRequests.list(targets[0]!)),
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
    expect(fresh.entries.map((entry) => entry.number)).toEqual([1, 5, 2]);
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
