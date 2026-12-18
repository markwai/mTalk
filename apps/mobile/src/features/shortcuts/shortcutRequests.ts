import { Atom } from "effect/reactivity";

import { activeAppWindowId, type AppWindowId } from "../../lib/appWindows";
import { appAtomRegistry } from "../../state/atom-registry";
import type { WorkspaceTab } from "../layout/workspace/workspace-tabs-state";

export interface ShortcutSearchRequest {
  readonly id: number;
  readonly windowId: AppWindowId | null;
  readonly tab: WorkspaceTab;
}

export interface ShortcutWorkspaceActions {
  readonly startNewTask: (options?: { readonly autoStartVoice?: boolean }) => void;
  readonly openSearchTab: () => WorkspaceTab | null;
}

const workspaceActionsByWindow = new Map<AppWindowId, ShortcutWorkspaceActions>();
let nextSearchRequestId = 0;
// Cold-start shortcuts can arrive while AdaptiveWorkspaceLayout waits for preferences to hydrate.
// Hold the latest workspace shortcut until the layout mounts and registers its handlers.
let pendingWorkspaceAction: (() => void) | null = null;

export const shortcutSearchRequestAtom = Atom.make<ShortcutSearchRequest | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:shortcuts:search-request"),
);

export function clearPendingShortcutWorkspaceAction(): void {
  pendingWorkspaceAction = null;
}

export function registerShortcutWorkspaceActions(
  windowId: AppWindowId,
  actions: ShortcutWorkspaceActions,
): () => void {
  workspaceActionsByWindow.set(windowId, actions);
  const queued = pendingWorkspaceAction;
  if (queued !== null) {
    pendingWorkspaceAction = null;
    queued();
  }
  return () => {
    if (workspaceActionsByWindow.get(windowId) === actions) {
      workspaceActionsByWindow.delete(windowId);
    }
  };
}

function activeWorkspaceEntry(): {
  readonly windowId: AppWindowId;
  readonly actions: ShortcutWorkspaceActions;
} | null {
  const active = activeAppWindowId();
  if (active !== null) {
    const actions = workspaceActionsByWindow.get(active);
    if (actions) return { windowId: active, actions };
  }
  const last = [...workspaceActionsByWindow.entries()].at(-1);
  return last ? { windowId: last[0], actions: last[1] } : null;
}

export function dispatchShortcutNewTask(options?: { readonly autoStartVoice?: boolean }): boolean {
  const entry = activeWorkspaceEntry();
  if (!entry) {
    pendingWorkspaceAction = () => {
      dispatchShortcutNewTask(options);
    };
    return false;
  }
  pendingWorkspaceAction = null;
  entry.actions.startNewTask(options);
  return true;
}

export function dispatchShortcutSearch(): boolean {
  const entry = activeWorkspaceEntry();
  if (!entry) {
    pendingWorkspaceAction = () => {
      dispatchShortcutSearch();
    };
    return false;
  }
  pendingWorkspaceAction = null;
  const tab = entry.actions.openSearchTab();
  if (tab === null) return true;
  nextSearchRequestId += 1;
  appAtomRegistry.set(shortcutSearchRequestAtom, {
    id: nextSearchRequestId,
    windowId: entry.windowId,
    tab,
  });
  return true;
}

export function consumeShortcutSearchRequest(id: number): boolean {
  const current = appAtomRegistry.get(shortcutSearchRequestAtom);
  if (current?.id !== id) return false;
  appAtomRegistry.set(shortcutSearchRequestAtom, null);
  return true;
}
