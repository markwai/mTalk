import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import {
  clearPendingShortcutWorkspaceAction,
  consumeShortcutSearchRequest,
  dispatchShortcutNewTask,
  dispatchShortcutSearch,
  registerShortcutWorkspaceActions,
  shortcutSearchRequestAtom,
} from "./shortcutRequests";

describe("shortcutRequests", () => {
  beforeEach(() => {
    clearPendingShortcutWorkspaceAction();
    appAtomRegistry.set(shortcutSearchRequestAtom, null);
  });

  it("queues cold-start search until workspace actions register, then opens and emits request", () => {
    expect(dispatchShortcutSearch()).toBe(false);
    expect(appAtomRegistry.get(shortcutSearchRequestAtom)).toBeNull();

    const openSearchTab = vi.fn(() => "threads" as const);
    const startNewTask = vi.fn();
    const unregister = registerShortcutWorkspaceActions("window-1" as never, {
      openSearchTab,
      startNewTask,
    });

    expect(openSearchTab).toHaveBeenCalledTimes(1);
    const request = appAtomRegistry.get(shortcutSearchRequestAtom);
    expect(request).toMatchObject({ windowId: "window-1", tab: "threads" });
    expect(consumeShortcutSearchRequest(request!.id)).toBe(true);
    expect(appAtomRegistry.get(shortcutSearchRequestAtom)).toBeNull();
    unregister();
  });

  it("queues cold-start voice task with autoStartVoice preserved until workspace registers", () => {
    expect(dispatchShortcutNewTask({ autoStartVoice: true })).toBe(false);

    const openSearchTab = vi.fn(() => "threads" as const);
    const startNewTask = vi.fn();
    const unregister = registerShortcutWorkspaceActions("window-2" as never, {
      openSearchTab,
      startNewTask,
    });

    expect(startNewTask).toHaveBeenCalledTimes(1);
    expect(startNewTask).toHaveBeenCalledWith({ autoStartVoice: true });
    unregister();
  });

  it("lets a newer shortcut or clear supersede an earlier queued workspace action", () => {
    expect(dispatchShortcutSearch()).toBe(false);
    expect(dispatchShortcutNewTask({ autoStartVoice: true })).toBe(false);

    const openSearchTab = vi.fn(() => "threads" as const);
    const startNewTask = vi.fn();
    const unregister = registerShortcutWorkspaceActions("window-3" as never, {
      openSearchTab,
      startNewTask,
    });

    expect(openSearchTab).not.toHaveBeenCalled();
    expect(startNewTask).toHaveBeenCalledTimes(1);
    unregister();

    expect(dispatchShortcutSearch()).toBe(false);
    clearPendingShortcutWorkspaceAction();
    const openSearchAfterClear = vi.fn(() => "threads" as const);
    const unregister2 = registerShortcutWorkspaceActions("window-4" as never, {
      openSearchTab: openSearchAfterClear,
      startNewTask: vi.fn(),
    });
    expect(openSearchAfterClear).not.toHaveBeenCalled();
    unregister2();
  });
});
