import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  INCOGNITO_BROWSER_PROFILE_ID,
  ThreadId,
  type ClientSettings,
  type DesktopPreviewBridge,
  type DesktopPreviewTabState,
  type PreviewSessionSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../test/render";

const mocks = vi.hoisted(() => ({
  getClientSettings: vi.fn<() => Promise<ClientSettings | null>>(),
  setClientSettings: vi.fn<(settings: ClientSettings) => Promise<void>>(),
  createTab: vi.fn<DesktopPreviewBridge["createTab"]>(),
  closeTab: vi.fn<DesktopPreviewBridge["closeTab"]>(),
  suspendTab: vi.fn<DesktopPreviewBridge["suspendTab"]>(),
  registerWebview: vi.fn<DesktopPreviewBridge["registerWebview"]>(),
  getPreviewConfig: vi.fn<DesktopPreviewBridge["getPreviewConfig"]>(),
  setShown: vi.fn<DesktopPreviewBridge["setShown"]>(),
  setCaptureDrawn: vi.fn<DesktopPreviewBridge["setCaptureDrawn"]>(),
  stateListeners: new Set<(tabId: string, state: DesktopPreviewTabState) => void>(),
}));

vi.mock(import("~/env"), async (original) => ({ ...(await original()), isElectron: true }));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));

vi.mock(import("~/localApi"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    ensureLocalApi: () => ({ ...actual.ensureLocalApi(), persistence: mocks as never }),
  };
});

// The Electron desktop bridge; a browser has none.
vi.mock(import("~/components/preview/previewBridge"), async (original) => ({
  ...(await original()),
  previewBridge: {
    createTab: mocks.createTab,
    closeTab: mocks.closeTab,
    suspendTab: mocks.suspendTab,
    registerWebview: mocks.registerWebview,
    getPreviewConfig: mocks.getPreviewConfig,
    setShown: mocks.setShown,
    setCaptureDrawn: mocks.setCaptureDrawn,
    onStateChange: (listener: (tabId: string, state: DesktopPreviewTabState) => void) => {
      mocks.stateListeners.add(listener);
      return () => {
        mocks.stateListeners.delete(listener);
      };
    },
  } as never,
}));

vi.mock(import("~/components/preview/usePreviewBridge"), async (original) => ({
  ...(await original()),
  usePreviewBridge: () => undefined,
}));

import {
  __resetClientSettingsPersistenceForTests,
  ensureClientSettingsHydrated,
} from "~/hooks/useSettings";
import { reconcilePreviewServerSessions, resetPreviewStateForTests } from "~/previewStateStore";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { useBrowserSurfaceStore } from "./browserSurfaceStore";
import { ElectronBrowserHost } from "./ElectronBrowserHost";
import { IDLE_WEBVIEW_HIBERNATION_MS } from "./HostedBrowserWebview";
import { previewRuntimeTabId } from "./previewRuntimeTabId";

const threadRef = scopeThreadRef(
  EnvironmentId.make("host-webview-order"),
  ThreadId.make("thread-webview-order"),
);

const snapshot = (tabId: string, updatedAt: string): PreviewSessionSnapshot => ({
  threadId: threadRef.threadId,
  tabId,
  navStatus: { _tag: "Success", url: `https://example.com/${tabId}`, title: tabId },
  canGoBack: false,
  canGoForward: false,
  updatedAt,
});

function setup(): Disposable {
  __resetClientSettingsPersistenceForTests();
  mocks.getClientSettings.mockReset().mockResolvedValue(DEFAULT_CLIENT_SETTINGS);
  mocks.setClientSettings.mockReset().mockResolvedValue(undefined);
  mocks.createTab.mockReset().mockResolvedValue(undefined);
  mocks.closeTab.mockReset().mockResolvedValue(undefined);
  mocks.suspendTab.mockReset().mockResolvedValue({ suspended: false, resumeUrl: null });
  mocks.registerWebview.mockReset().mockResolvedValue(undefined);
  mocks.setShown.mockReset().mockResolvedValue(undefined);
  mocks.setCaptureDrawn.mockReset().mockResolvedValue(undefined);
  mocks.stateListeners.clear();
  mocks.getPreviewConfig.mockReset().mockResolvedValue({
    partition: "persist:t3-preview-default",
    webPreferences: "contextIsolation=yes",
    preloadUrl: null,
  });
  return {
    [Symbol.dispose]() {
      useBrowserSurfaceStore.setState({ byTabId: {}, activityByTabId: {} });
      resetPreviewStateForTests();
      __resetClientSettingsPersistenceForTests();
    },
  };
}

async function renderHost() {
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(
      <AppAtomRegistryProvider>
        <ElectronBrowserHost />
      </AppAtomRegistryProvider>,
    ),
  );
  // Unmounting releases each tab on a close timer; run it now so it never fires in a later test.
  stack.defer(async () => {
    using _timers = fakeTimers();
    await screen.unmount();
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(() => ensureClientSettingsHydrated());
  const environment = stack.move();
  return { container: screen.container, [Symbol.asyncDispose]: () => environment.disposeAsync() };
}

describe("ElectronBrowserHost", () => {
  it("never moves a tab's webview when the server reorders tabs by last update", async () => {
    using _state = setup();
    reconcilePreviewServerSessions(threadRef, {
      sessions: [
        snapshot("tab_7", "2026-01-01T00:00:01.000Z"),
        snapshot("tab_8", "2026-01-01T00:00:02.000Z"),
      ],
      serverEpoch: "server-a",
      revision: 1,
    });
    await using screen = await renderHost();

    const host = screen.container.querySelector("[data-electron-browser-host]")!;
    const webviews = () => [...host.querySelectorAll("webview")];
    const before = webviews();
    expect(before.map((node) => node.getAttribute("data-preview-server-tab")).toSorted()).toEqual([
      "tab_7",
      "tab_8",
    ]);

    // Electron destroys a webview's guest when its element leaves the DOM, so a reorder that
    // detaches and re-inserts the element blanks the tab.
    const detached: Node[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) detached.push(...record.removedNodes);
    });
    observer.observe(host, { childList: true, subtree: true });

    await act(async () => {
      reconcilePreviewServerSessions(threadRef, {
        sessions: [
          snapshot("tab_8", "2026-01-01T00:00:02.000Z"),
          snapshot("tab_7", "2026-01-01T00:00:03.000Z"),
        ],
        serverEpoch: "server-a",
        revision: 2,
      });
    });
    observer.takeRecords().forEach((record) => detached.push(...record.removedNodes));
    observer.disconnect();

    expect(detached).toEqual([]);
    const after = webviews();
    expect(after).toHaveLength(2);
    expect(after.every((node, index) => node.isSameNode(before[index]!))).toBe(true);
  });

  it("hibernates an idle hidden human-opened tab without closing it and reloads its latest URL on revisit", async () => {
    using _state = setup();
    using _timers = fakeTimers();
    const tabId = "tab_idle_hibernate";
    const runtimeTabId = previewRuntimeTabId(threadRef, "server-a", tabId);
    mocks.suspendTab.mockResolvedValue({
      suspended: true,
      resumeUrl: "https://example.com/navigated-page",
    });

    reconcilePreviewServerSessions(threadRef, {
      sessions: [snapshot(tabId, "2026-01-01T00:00:01.000Z")],
      serverEpoch: "server-a",
      revision: 1,
    });
    await using screen = await renderHost();
    const host = screen.container.querySelector("[data-electron-browser-host]")!;
    expect(host.querySelectorAll("webview")).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(IDLE_WEBVIEW_HIBERNATION_MS);
    });

    expect(mocks.suspendTab).toHaveBeenCalledWith(runtimeTabId);
    expect(mocks.closeTab).not.toHaveBeenCalled();
    expect(host.querySelectorAll("webview")).toHaveLength(0);
    expect(
      host
        .querySelector(`[data-preview-viewport="${CSS.escape(runtimeTabId)}"]`)
        ?.getAttribute("data-preview-hibernated"),
    ).toBe("true");

    // Showing the tab wakes the webview at the suspended resume URL.
    await act(async () => {
      const owner = Symbol("test-owner");
      useBrowserSurfaceStore.getState().claim(runtimeTabId, owner, false);
      useBrowserSurfaceStore
        .getState()
        .present(runtimeTabId, owner, { x: 0, y: 0, width: 800, height: 600 }, true, 0, 30);
    });

    const woken = host.querySelector("webview");
    expect(woken).not.toBeNull();
    expect(woken?.getAttribute("src")).toBe("https://example.com/navigated-page");
    expect(
      host
        .querySelector(`[data-preview-viewport="${CSS.escape(runtimeTabId)}"]`)
        ?.getAttribute("data-preview-hibernated"),
    ).toBeNull();
  });

  it("never hibernates incognito tabs or tabs that become visible while suspend is in flight", async () => {
    using _state = setup();
    using _timers = fakeTimers();
    const raceTabId = "tab_race_wake";
    const incognitoTabId = "tab_incognito";
    const raceRuntimeTabId = previewRuntimeTabId(threadRef, "server-a", raceTabId);

    let resolveSuspend: ((value: { suspended: boolean; resumeUrl: string | null }) => void) | null =
      null;
    mocks.suspendTab.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSuspend = resolve;
        }),
    );

    reconcilePreviewServerSessions(threadRef, {
      sessions: [
        snapshot(raceTabId, "2026-01-01T00:00:01.000Z"),
        {
          ...snapshot(incognitoTabId, "2026-01-01T00:00:02.000Z"),
          profileId: INCOGNITO_BROWSER_PROFILE_ID,
        },
      ],
      serverEpoch: "server-a",
      revision: 1,
    });
    await using screen = await renderHost();
    const host = screen.container.querySelector("[data-electron-browser-host]")!;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(IDLE_WEBVIEW_HIBERNATION_MS);
    });

    expect(mocks.suspendTab).toHaveBeenCalledTimes(1);
    expect(mocks.suspendTab).toHaveBeenCalledWith(raceRuntimeTabId);

    // User switches back to the tab while suspendTab is still in flight.
    await act(async () => {
      const owner = Symbol("test-owner-race");
      useBrowserSurfaceStore.getState().claim(raceRuntimeTabId, owner, false);
      useBrowserSurfaceStore
        .getState()
        .present(raceRuntimeTabId, owner, { x: 0, y: 0, width: 800, height: 600 }, true, 0, 30);
      resolveSuspend?.({ suspended: true, resumeUrl: "https://example.com/fresh" });
      await Promise.resolve();
    });

    const woken = host.querySelector(`[data-preview-tab="${CSS.escape(raceRuntimeTabId)}"]`);
    expect(woken).not.toBeNull();
    expect(woken?.getAttribute("src")).toBe("https://example.com/fresh");
  });
});
