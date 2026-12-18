import type { Action } from "expo-quick-actions";
import { type M, msg } from "gt-react-native";
import type { NavigationState } from "@react-navigation/native";
import {
  resolveThreadRequest,
  type ThreadListStatusInput,
} from "@t3tools/client-runtime/state/thread-status";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";

import type { RecentThreadShortcut } from "../../persistence/imperative";

const MAX_RECENT_THREAD_SHORTCUTS = 3;

export const NEW_TASK_SHORTCUT_ID = "new-task";
export const NEW_TASK_SHORTCUT_HREF = "/new";
export const SEARCH_SHORTCUT_ID = "search";
export const SEARCH_SHORTCUT_HREF = "/search";
export const VOICE_TASK_SHORTCUT_ID = "voice-task";
export const VOICE_TASK_SHORTCUT_HREF = "/new?voice=1";

const ANDROID_SHORTCUT_ICON = "shortcut_icon";
const IOS_NEW_TASK_ICON = "symbol:square.and.pencil";
const IOS_SEARCH_ICON = "symbol:magnifyingglass";
const IOS_VOICE_TASK_ICON = "symbol:mic";
const IOS_WAITING_THREAD_ICON = "symbol:exclamationmark.bubble";
const IOS_RECENT_THREAD_ICON = "symbol:text.bubble";

const THREAD_SHORTCUT_HREF_PATTERN = /^\/threads\/[^/?#]+\/[^/?#]+$/;

export type ShortcutPlatform = "ios" | "android";
export type WaitingShortcutRequestKind = NonNullable<ReturnType<typeof resolveThreadRequest>>;

export interface WaitingThreadShortcut {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  readonly requestKind: WaitingShortcutRequestKind;
}

export type WaitingThreadCandidate = ThreadListStatusInput & {
  readonly environmentId: string;
  readonly id: string;
  readonly title: string;
  readonly archivedAt: string | null;
  readonly updatedAt: string;
  readonly pendingUserInputAt?: string | null;
};

function threadShortcutHref(thread: {
  readonly environmentId: string;
  readonly threadId: string;
}): string {
  return `/threads/${encodeURIComponent(thread.environmentId)}/${encodeURIComponent(thread.threadId)}`;
}

function firstRouteParam(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) {
    return value[0] ?? null;
  }

  return value ?? null;
}

/** Never throw: malformed deep-link or restored ids can fail schema constructors during root-stack render. */
export function activeThreadRef(state: NavigationState): ScopedThreadRef | null {
  const route = state.routes[state.index];
  if (route?.name !== "Thread") {
    return null;
  }

  try {
    const params = route.params as
      | {
          readonly environmentId?: string | string[];
          readonly threadId?: string | string[];
        }
      | undefined;
    const environmentId = firstRouteParam(params?.environmentId)?.trim();
    const threadId = firstRouteParam(params?.threadId)?.trim();
    if (!environmentId || !threadId) {
      return null;
    }

    return {
      environmentId: EnvironmentId.make(environmentId),
      threadId: ThreadId.make(threadId),
    };
  } catch {
    return null;
  }
}

function threadShortcutLabel(title: string, m: M): string {
  const trimmed = title.trim();
  return trimmed.length > 0
    ? trimmed
    : m(msg({ context: "fallback name for an untitled thread" })`Thread`);
}

function waitingSubtitle(kind: WaitingShortcutRequestKind, m: M): string {
  switch (kind) {
    case "approval":
      return m(msg("Needs approval"));
    case "input":
      return m(msg("Needs input"));
    case "action":
      return m(msg("Needs action"));
    case "request":
      return m(msg("Needs review"));
  }
}

function requestPriority(kind: WaitingShortcutRequestKind): number {
  return kind === "request" ? 1 : 0;
}

function waitingTimestampMs(thread: WaitingThreadCandidate): number {
  const raw = thread.pendingUserInputAt ?? thread.updatedAt;
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** Picks the single highest-priority non-archived thread waiting on user input or approval. */
export function selectWaitingThreadShortcut(
  threads: ReadonlyArray<WaitingThreadCandidate>,
): WaitingThreadShortcut | null {
  let best: {
    readonly thread: WaitingThreadCandidate;
    readonly requestKind: WaitingShortcutRequestKind;
    readonly priority: number;
    readonly timestampMs: number;
  } | null = null;

  for (const thread of threads) {
    if (thread.archivedAt !== null) continue;
    const requestKind = resolveThreadRequest(thread);
    if (requestKind === null) continue;
    const priority = requestPriority(requestKind);
    const timestampMs = waitingTimestampMs(thread);
    if (
      best === null ||
      priority < best.priority ||
      (priority === best.priority &&
        (timestampMs > best.timestampMs ||
          (timestampMs === best.timestampMs &&
            (thread.environmentId < best.thread.environmentId ||
              (thread.environmentId === best.thread.environmentId && thread.id < best.thread.id)))))
    ) {
      best = { thread, requestKind, priority, timestampMs };
    }
  }

  return best
    ? {
        environmentId: best.thread.environmentId,
        threadId: best.thread.id,
        title: best.thread.title,
        requestKind: best.requestKind,
      }
    : null;
}

/** Launcher shortcuts survive updates; allowlist destinations so malformed or stale paths cannot navigate. */
export function shortcutHref(action: Action): string | null {
  const href = action.params?.href;
  if (typeof href !== "string") {
    return null;
  }

  return href === NEW_TASK_SHORTCUT_HREF ||
    href === SEARCH_SHORTCUT_HREF ||
    href === VOICE_TASK_SHORTCUT_HREF ||
    THREAD_SHORTCUT_HREF_PATTERN.test(href)
    ? href
    : null;
}

export function withRecentThreadShortcut(
  current: ReadonlyArray<RecentThreadShortcut>,
  opened: RecentThreadShortcut,
): ReadonlyArray<RecentThreadShortcut> {
  const existing = current.find(
    (thread) =>
      thread.environmentId === opened.environmentId && thread.threadId === opened.threadId,
  );
  const title = opened.title.trim().length > 0 ? opened.title : (existing?.title ?? opened.title);
  if (current[0] === existing && existing !== undefined && existing.title === title) {
    return current;
  }

  return [
    { environmentId: opened.environmentId, threadId: opened.threadId, title },
    ...current.filter((thread) => thread !== existing),
  ].slice(0, MAX_RECENT_THREAD_SHORTCUTS);
}

export function buildShortcutActions(input: {
  readonly waiting: WaitingThreadShortcut | null;
  readonly recents: ReadonlyArray<RecentThreadShortcut>;
  readonly archivedThreadKeys?: ReadonlySet<string>;
  readonly platform: ShortcutPlatform;
  readonly m: M;
}): Action[] {
  const { waiting, recents, archivedThreadKeys, platform, m } = input;
  const isIos = platform === "ios";
  const actions: Action[] = [
    {
      id: NEW_TASK_SHORTCUT_ID,
      title: m(msg("New task")),
      icon: isIos ? IOS_NEW_TASK_ICON : ANDROID_SHORTCUT_ICON,
      params: { href: NEW_TASK_SHORTCUT_HREF },
    },
    {
      id: SEARCH_SHORTCUT_ID,
      title: m(msg("Search")),
      icon: isIos ? IOS_SEARCH_ICON : ANDROID_SHORTCUT_ICON,
      params: { href: SEARCH_SHORTCUT_HREF },
    },
    {
      id: VOICE_TASK_SHORTCUT_ID,
      title: m(msg("Voice task")),
      icon: isIos ? IOS_VOICE_TASK_ICON : ANDROID_SHORTCUT_ICON,
      params: { href: VOICE_TASK_SHORTCUT_HREF },
    },
  ];

  if (waiting !== null) {
    const href = threadShortcutHref(waiting);
    actions.push({
      id: `thread:${href}`,
      title: threadShortcutLabel(waiting.title, m),
      ...(isIos ? { subtitle: waitingSubtitle(waiting.requestKind, m) } : {}),
      icon: isIos ? IOS_WAITING_THREAD_ICON : ANDROID_SHORTCUT_ICON,
      params: { href },
    });
    return actions;
  }

  const recent = recents.find(
    (thread) => !archivedThreadKeys?.has(`${thread.environmentId}:${thread.threadId}`),
  );
  if (recent) {
    const href = threadShortcutHref(recent);
    actions.push({
      // URI-encoded hrefs avoid env/thread id collisions that plain hyphen joins allow.
      id: `thread:${href}`,
      title: threadShortcutLabel(recent.title, m),
      ...(isIos ? { subtitle: m(msg("Last chat")) } : {}),
      icon: isIos ? IOS_RECENT_THREAD_ICON : ANDROID_SHORTCUT_ICON,
      params: { href },
    });
  }

  return actions;
}

export function shortcutActionsSignature(actions: ReadonlyArray<Action>): string {
  return JSON.stringify(
    actions.map((action) => [
      action.id,
      action.title,
      action.subtitle ?? null,
      action.icon ?? null,
      action.params?.href ?? null,
    ]),
  );
}
