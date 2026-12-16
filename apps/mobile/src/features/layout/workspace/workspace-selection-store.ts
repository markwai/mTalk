import type { NavigationState } from "@react-navigation/native";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Linking from "expo-linking";
import { AppState, Dimensions, Platform } from "react-native";

import { environmentCatalog } from "../../../connection/catalog";
import { activeAppWindowId, type AppWindowId } from "../../../lib/appWindows";
import { deriveLayout } from "../../../lib/layout";
import {
  NATIVE_METRICS_TIMEOUT_MS,
  nativeWorkspaceColumnsSupportedFor,
} from "../../../native/NativeWorkspaceColumns";
import {
  currentNativeLayoutMetrics,
  firstNativeLayoutMetrics,
} from "../../../native/native-layout-metrics";
import { loadPreferences, savePreferencesPatch } from "../../../persistence/imperative";
import { rootStackState, type RootStackNavigation } from "../../../lib/root-stack-reset";
import { workspaceRoutesOf } from "../workspace-overlay-routes";
import type { ThreadWorkGroupScrollPosition } from "../../threads/thread-feed-scroll-position";
import type { WorkspaceSelections } from "../../../persistence/mobile-preferences";
import { appAtomRegistry } from "../../../state/atom-registry";
import { environmentPresentations } from "../../../state/presentation";
import { environmentShell } from "../../../state/shell";
import { environmentThreadShells, startOpeningEnvironmentThread } from "../../../state/threads";
import {
  rememberedSettingsPage,
  rememberedThreadReopens,
  threadHasPageOpened,
  workspaceSelectionsIn,
  type WorkspaceSelectionCheck,
} from "./workspace-tab-navigation";

// Only iOS columns reopen a remembered page; Android always opens a tab on its list.
const REMEMBERS = Platform.OS === "ios";

// Read synchronously when a tab opens, so it lives in memory and is saved when the app leaves
// the foreground rather than on every chat switch.
let selections: WorkspaceSelections = {};
let saved = selections;
// mTalk: each window's own pages, so a tab switch in one window never reopens another window's
// page. The shared selections above are the window used last, saved, and seed a new window.
const windowSelections = new Map<AppWindowId, WorkspaceSelections>();
let hydration: Promise<void> | null = null;
// The chat a tab switch or a cold start reopened by itself, until the user opens something.
const reopenedThreads = new Map<
  AppWindowId,
  { readonly thread: NonNullable<WorkspaceSelections["threads"]>; readonly number: number }
>();
let reopenings = 0;

function save() {
  const writing = selections;
  if (saved === writing) return;
  // Marked saved only once written, so a failed write is retried on the next background.
  void savePreferencesPatch({ workspaceSelections: writing })
    .then(() => {
      saved = writing;
    })
    .catch(() => undefined);
}

// Route keys only name routes of the session that wrote them; a saved one would make a tab rebuild
// its page under a stale key, which UIKit animates as a pop and a push.
function withoutRouteKeys(saved: WorkspaceSelections | undefined): WorkspaceSelections {
  const omitKey = <Selection extends { readonly key?: string }>({ key: _, ...rest }: Selection) =>
    rest;
  const {
    threads,
    workstreams,
    pullRequests,
    issues,
    settingsKey: _,
    threadsDraft: _draft,
    ...rest
  } = saved ?? {};
  return {
    ...rest,
    ...(threads ? { threads: omitKey(threads) } : {}),
    ...(workstreams ? { workstreams: omitKey(workstreams) } : {}),
    ...(pullRequests ? { pullRequests: omitKey(pullRequests) } : {}),
    ...(issues ? { issues: omitKey(issues) } : {}),
  };
}

/** Loads the saved selections once; pages visited before it resolves win over saved ones. */
export function hydrateWorkspaceSelections() {
  if (!REMEMBERS) return Promise.resolve();
  hydration ??= loadPreferences()
    .then((preferences) => {
      selections = { ...withoutRouteKeys(preferences.workspaceSelections), ...selections };
      saved = selections;
      AppState.addEventListener("change", (status) => {
        if (status !== "active") save();
      });
    })
    .catch(() => undefined);
  return hydration;
}

export function currentWorkspaceSelections(windowId?: AppWindowId) {
  return (windowId === undefined ? undefined : windowSelections.get(windowId)) ?? selections;
}

export function forgetWorkspaceSelections(windowId: AppWindowId) {
  windowSelections.delete(windowId);
  reopenedThreads.delete(windowId);
  leftPositions.delete(windowId);
}

/**
 * The navigation container's `onReady` and `onStateChange`: remembers the page each tab is
 * showing. The initial state, such as a cold start's reopened chat, reaches only `onReady`.
 * With a window id it records that window's own pages; without, the window in use's, which are
 * saved and seed a new window.
 */
export function recordWorkspaceSelections(
  state: NavigationState | undefined,
  windowId?: AppWindowId,
) {
  if (!REMEMBERS || !state) return;
  const routes = state.routes.slice(0, state.index + 1);
  const current = workspaceSelectionsIn(routes, currentWorkspaceSelections(windowId));
  if (windowId === undefined) selections = current;
  else windowSelections.set(windowId, current);
  const id = windowId ?? activeAppWindowId() ?? 0;
  const reopened = reopenedThreads.get(id)?.thread;
  // Opening another chat, or anything from the reopened one, makes what is on screen the user's.
  if (
    reopened &&
    (!sameThread(reopened, current.threads) || threadHasPageOpened(routes, reopened))
  ) {
    reopenedThreads.delete(id);
  }
}

function sameThread(
  left: { readonly environmentId: string; readonly threadId: string },
  right: { readonly environmentId: string; readonly threadId: string } | undefined,
) {
  return left.environmentId === right?.environmentId && left.threadId === right.threadId;
}

/** Marks the chat a tab switch reopened by itself; see `threadReopenedByTab`. */
export function markWorkspaceThreadReopened(
  thread: WorkspaceSelections["threads"],
  windowId = activeAppWindowId() ?? 0,
) {
  if (thread) reopenedThreads.set(windowId, { thread, number: ++reopenings });
  else reopenedThreads.delete(windowId);
}

/**
 * The number of the reopening that put this chat on screen, or null when somebody opened it.
 * Nobody asked for a reopened chat, so its screen closes it when it turns out archived or
 * deleted, where a chat somebody opened shows what it has. iOS keeps a screen mounted across tab
 * switches, so what the screen learned counts for one reopening only.
 */
export function workspaceThreadReopening(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  windowId = activeAppWindowId() ?? 0,
) {
  const reopened = reopenedThreads.get(windowId);
  return reopened !== undefined && sameThread(reopened.thread, { environmentId, threadId })
    ? reopened.number
    : null;
}

function environmentRemoved(environmentId: string) {
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  return (
    catalog.isReady &&
    !appAtomRegistry
      .get(environmentPresentations.presentationsAtom)
      .has(environmentId as EnvironmentId)
  );
}

/** Reads what `rememberedThreadReopens` decides from: the shell rows and the removals it applied. */
export const workspaceSelectionCheck: WorkspaceSelectionCheck = {
  thread: (selection) => {
    if (environmentRemoved(selection.environmentId)) return false;
    const environmentId = selection.environmentId as EnvironmentId;
    const threadId = selection.threadId as ThreadId;
    return rememberedThreadReopens({
      listed: appAtomRegistry
        .get(environmentThreadShells.environmentThreadIndexAtom(environmentId))
        .has(threadId),
      removed: appAtomRegistry
        .get(environmentShell.stateValueAtom(environmentId))
        .removedAt.has(threadId),
    });
  },
  pullRequest: (selection) => !environmentRemoved(selection.environmentId),
  issue: (selection) => !environmentRemoved(selection.environmentId),
};

// Where the remembered chat was read when its screen closed. Without columns the way to another
// tab pops the chat, so its screen cannot keep the place itself.
const leftPositions = new Map<
  AppWindowId,
  ThreadWorkGroupScrollPosition & { readonly environmentId: string; readonly threadId: string }
>();

/** Whether a closing chat screen is the remembered chat of a window without columns. */
export function workspaceThreadKeepsPosition(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  windowId = activeAppWindowId() ?? 0,
) {
  const thread = currentWorkspaceSelections(windowId).threads;
  return (
    REMEMBERS &&
    thread !== undefined &&
    sameThread(thread, { environmentId, threadId }) &&
    !workspaceHasColumns(currentNativeLayoutMetrics(windowId))
  );
}

/** Called by the remembered chat's closing screen; no position means it followed the end. */
export function leaveWorkspaceThreadPosition(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  position: ThreadWorkGroupScrollPosition | undefined,
  windowId = activeAppWindowId() ?? 0,
) {
  if (position) leftPositions.set(windowId, { ...position, environmentId, threadId });
  else leftPositions.delete(windowId);
}

/** Where a chat the workspace reopened by itself was read; a chat somebody opened has none. */
export function workspaceThreadReturnPosition(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  windowId = activeAppWindowId() ?? 0,
) {
  const leftPosition = leftPositions.get(windowId);
  return workspaceThreadReopening(environmentId, threadId, windowId) !== null &&
    leftPosition !== undefined &&
    sameThread(leftPosition, { environmentId, threadId })
    ? leftPosition
    : undefined;
}

/** Stops reopening a chat its own screen found archived or deleted. */
export function forgetWorkspaceThread(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  windowId = activeAppWindowId() ?? 0,
) {
  const current = currentWorkspaceSelections(windowId);
  const { threads, ...rest } = current;
  if (threads && sameThread(threads, { environmentId, threadId })) {
    windowSelections.set(windowId, rest);
    if (sameThread(threads, selections.threads)) {
      const { threads: _, ...savedRest } = selections;
      selections = savedRest;
    }
  }
  const reopened = reopenedThreads.get(windowId)?.thread;
  if (reopened && sameThread(reopened, { environmentId, threadId }))
    reopenedThreads.delete(windowId);
}

/** Whether the window lays the workspace out in columns, by the rule the layout itself uses. */
export function workspaceHasColumns(metrics = currentNativeLayoutMetrics()) {
  const { width, height } = metrics ?? Dimensions.get("window");
  return deriveLayout({
    width,
    height,
    nativeMetrics: metrics,
    nativeWorkspace: nativeWorkspaceColumnsSupportedFor(metrics),
  }).usesSplitView;
}

/** The Settings page a bare `settings` link opens beside the list when there are columns. */
export function settingsLinkPage(windowId = activeAppWindowId() ?? 0) {
  return REMEMBERS && workspaceHasColumns(currentNativeLayoutMetrics(windowId))
    ? rememberedSettingsPage(currentWorkspaceSelections(windowId))
    : undefined;
}

/**
 * Where a cold start without a link opens. A window that starts with columns reopens the last
 * chat beside the list instead of an empty detail column; a compact window opens on the list.
 * It waits for the first layout metrics as long as the workspace itself does.
 */
export async function launchWorkspaceURL(windowId: AppWindowId): Promise<string | null> {
  if (!REMEMBERS) return null;
  await hydrateWorkspaceSelections();
  const thread = selections.threads;
  if (!thread) return null;
  const knownWidth = currentNativeLayoutMetrics(windowId)?.width ?? Dimensions.get("window").width;
  if (!(Platform.OS === "ios" && Platform.isPad) && knownWidth < 600) return null;
  const metrics = firstNativeLayoutMetrics(windowId, NATIVE_METRICS_TIMEOUT_MS);
  // Read the chat's cached copy while the layout metrics are still on their way.
  startOpeningEnvironmentThread(thread.environmentId as EnvironmentId, thread.threadId as ThreadId);
  // The opening window's own layout: another window may have columns while this one does not.
  const windowMetrics = await metrics;
  if (!workspaceHasColumns(windowMetrics) || !workspaceSelectionCheck.thread(thread)) return null;
  markWorkspaceThreadReopened(thread, windowId);
  // createURL runs encodeURI over its path, which would encode each segment a second time.
  return `${Linking.createURL("/")}threads/${encodeURIComponent(thread.environmentId)}/${encodeURIComponent(thread.threadId)}`;
}

/** Whether the workspace shows its first detail page, directly above its list. */
export function firstWorkspaceDetailOpen(navigation: RootStackNavigation) {
  const state = rootStackState(navigation);
  if (!state) return false;
  const { workspace, overlays } = workspaceRoutesOf(state.routes.slice(0, state.index + 1));
  const list = (name: string | undefined) => name === "Home" || name === "Settings";
  return overlays.length === 0 && !list(workspace.at(-1)?.name) && list(workspace.at(-2)?.name);
}
