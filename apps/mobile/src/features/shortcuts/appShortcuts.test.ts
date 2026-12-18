import { describe, expect, it } from "vite-plus/test";
import { mSource } from "gt-react-native";

import type { RecentThreadShortcut } from "../../persistence/imperative";
import {
  buildShortcutActions,
  selectWaitingThreadShortcut,
  shortcutHref,
  withRecentThreadShortcut,
  type WaitingThreadCandidate,
} from "./appShortcuts";

function thread(suffix: string, title = `Thread ${suffix}`): RecentThreadShortcut {
  return { environmentId: `env-${suffix}`, threadId: `thread-${suffix}`, title };
}

function candidate(
  overrides: Partial<WaitingThreadCandidate> & { readonly id: string },
): WaitingThreadCandidate {
  return {
    environmentId: "env-1",
    title: `Thread ${overrides.id}`,
    archivedAt: null,
    updatedAt: "2026-12-17T10:00:00.000Z",
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: null,
    blockedOnThreadWait: false,
    connectionPhase: undefined,
    remoteWorking: false,
    ...overrides,
  };
}

describe("withRecentThreadShortcut", () => {
  it("moves a reopened thread to the front without duplicating it", () => {
    const next = withRecentThreadShortcut([thread("a"), thread("b")], thread("b"));
    expect(next.map((entry) => entry.threadId)).toEqual(["thread-b", "thread-a"]);
  });
});

describe("shortcutHref", () => {
  it("accepts exactly the destinations shortcuts can produce", () => {
    expect(shortcutHref({ id: "x", title: "x", params: { href: "/new" } })).toBe("/new");
    expect(shortcutHref({ id: "x", title: "x", params: { href: "/search" } })).toBe("/search");
    expect(shortcutHref({ id: "x", title: "x", params: { href: "/new?voice=1" } })).toBe(
      "/new?voice=1",
    );
    expect(shortcutHref({ id: "x", title: "x", params: { href: "/threads/env-1/thread-2" } })).toBe(
      "/threads/env-1/thread-2",
    );
    expect(
      shortcutHref({ id: "x", title: "x", params: { href: "/threads/env%201/thread%2F2" } }),
    ).toBe("/threads/env%201/thread%2F2");
    expect(shortcutHref({ id: "x", title: "x", params: { href: "/settings" } })).toBeNull();
    expect(shortcutHref({ id: "x", title: "x", params: { href: "/new?voice=0" } })).toBeNull();
  });
});

describe("selectWaitingThreadShortcut", () => {
  it("prioritizes non-archived agent approval/input over guest requests and picks newest", () => {
    const selected = selectWaitingThreadShortcut([
      candidate({
        id: "archived",
        hasPendingApprovals: true,
        updatedAt: "2026-12-17T12:00:00.000Z",
        archivedAt: "2026-12-17T12:01:00.000Z",
      }),
      candidate({
        id: "guest",
        pendingGuestMessageCount: 1,
        updatedAt: "2026-12-17T11:30:00.000Z",
      }),
      candidate({
        id: "older-approval",
        hasPendingApprovals: true,
        updatedAt: "2026-12-17T10:00:00.000Z",
      }),
      candidate({
        id: "newer-input",
        hasPendingUserInput: true,
        pendingUserInputAt: "2026-12-17T11:00:00.000Z",
        updatedAt: "2026-12-17T09:00:00.000Z",
      }),
    ]);

    expect(selected).toEqual({
      environmentId: "env-1",
      threadId: "newer-input",
      title: "Thread newer-input",
      requestKind: "input",
    });
  });
});

describe("buildShortcutActions", () => {
  it("builds 4 iOS actions with SF Symbols and waiting-thread subtitle", () => {
    const actions = buildShortcutActions({
      waiting: {
        environmentId: "env-1",
        threadId: "t-1",
        title: "Fix deploy",
        requestKind: "approval",
      },
      recents: [thread("a")],
      platform: "ios",
      m: mSource,
    });

    expect(actions).toEqual([
      {
        id: "new-task",
        title: "New task",
        icon: "symbol:square.and.pencil",
        params: { href: "/new" },
      },
      {
        id: "search",
        title: "Search",
        icon: "symbol:magnifyingglass",
        params: { href: "/search" },
      },
      {
        id: "voice-task",
        title: "Voice task",
        icon: "symbol:mic",
        params: { href: "/new?voice=1" },
      },
      {
        id: "thread:/threads/env-1/t-1",
        title: "Fix deploy",
        subtitle: "Needs approval",
        icon: "symbol:exclamationmark.bubble",
        params: { href: "/threads/env-1/t-1" },
      },
    ]);
  });

  it("falls back to first non-archived recent thread on iOS and omits slot 4 when empty", () => {
    const withFallback = buildShortcutActions({
      waiting: null,
      recents: [thread("a"), thread("b")],
      archivedThreadKeys: new Set(["env-a:thread-a"]),
      platform: "ios",
      m: mSource,
    });
    expect(withFallback.at(-1)).toEqual({
      id: "thread:/threads/env-b/thread-b",
      title: "Thread b",
      subtitle: "Last chat",
      icon: "symbol:text.bubble",
      params: { href: "/threads/env-b/thread-b" },
    });

    const withoutThreads = buildShortcutActions({
      waiting: null,
      recents: [],
      platform: "ios",
      m: mSource,
    });
    expect(withoutThreads.map((a) => a.id)).toEqual(["new-task", "search", "voice-task"]);
  });

  it("uses Android shortcut icon and omits subtitles on Android", () => {
    const actions = buildShortcutActions({
      waiting: {
        environmentId: "env-1",
        threadId: "t-1",
        title: "Review PR",
        requestKind: "input",
      },
      recents: [],
      platform: "android",
      m: mSource,
    });

    expect(actions).toHaveLength(4);
    expect(actions.every((action) => action.icon === "shortcut_icon")).toBe(true);
    expect(actions.every((action) => action.subtitle === undefined)).toBe(true);
  });
});
