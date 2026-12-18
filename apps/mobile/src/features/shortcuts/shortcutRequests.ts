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

export const shortcutSearchRequestAtom = Atom.make<ShortcutSearchRequest | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:shortcuts:search-request"),
);

export function registerShortcutWorkspaceActions(
  windowId: AppWindowId,
  actions: ShortcutWorkspaceActions,
): () => void {
  workspaceActionsByWindow.set(windowId, actions);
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
  if (!entry) return false;
  entry.actions.startNewTask(options);
  return true;
}

export function dispatchShortcutSearch(): boolean {
  const entry = activeWorkspaceEntry();
  if (!entry) return false;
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
