import { act, use, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import type { NativeLayoutMetrics } from "../lib/reserved-regions";

const bridge = vi.hoisted(() => ({
  foldedRailEdge: "right" as "none" | "left" | "right",
  windowMetrics: {
    width: 466,
    height: 678,
    hasHinge: true,
    horizontalSizeClass: "compact",
    verticalBarEdge: "right",
    safeArea: { top: 0, bottom: 20, left: 0, right: 70 },
    reservedRegions: [],
  } as NativeLayoutMetrics | null,
  fitToScreen: false,
  edges: undefined as readonly string[] | undefined,
  onMetrics: undefined as ((metrics: NativeLayoutMetrics) => void) | undefined,
  canSpanRail: false,
  spannedRail: null as { readonly edge: "left" | "right"; readonly width: number } | null,
  columnMetrics: null as NativeLayoutMetrics | null,
}));

vi.mock("react-native", () => ({
  View: ({ children }: { readonly children?: ReactNode }) => children ?? null,
}));
vi.mock("@react-navigation/elements", async () => {
  const { createContext } = await import("react");
  return { HeaderHeightContext: createContext<number | undefined>(undefined) };
});
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: ({ children }: { readonly children?: ReactNode }) => children ?? null,
  SafeAreaView: ({
    children,
    edges,
  }: {
    readonly children?: ReactNode;
    readonly edges?: readonly string[];
  }) => {
    bridge.edges = edges;
    return children ?? null;
  },
}));
vi.mock("./NativeLayoutObserver", () => ({
  NativeLayoutObserver: ({
    onChange,
  }: {
    readonly onChange?: (m: NativeLayoutMetrics) => void;
  }) => {
    bridge.onMetrics = onChange;
    return null;
  },
}));
vi.mock("./v5-workspace-context", async () => {
  const { createContext } = await import("react");
  return {
    NativeWorkspaceTabActivityContext: createContext(null),
    WorkspaceColumnMetricsContext: createContext(null),
  };
});
vi.mock("../mtalk/duoRailLayout", () => ({
  useFoldedDuoThreadFitToScreen: () => bridge.fitToScreen,
}));
vi.mock("./native-layout-metrics", async () => {
  const { createContext } = await import("react");
  return {
    CanSpanRailContext: createContext(false),
    NativeColumnLayoutMetricsContext: createContext<NativeLayoutMetrics | null>(null),
    SpannedRailContext: createContext<{
      readonly edge: "left" | "right";
      readonly width: number;
    } | null>(null),
    useFoldedDuoRailEdge: () => bridge.foldedRailEdge,
    useNativeLayoutMetrics: () => bridge.windowMetrics,
  };
});

import { NativeColumnContent } from "./NativeColumnContent.ios";
import {
  CanSpanRailContext,
  NativeColumnLayoutMetricsContext,
  SpannedRailContext,
} from "./native-layout-metrics";

function Probe() {
  bridge.canSpanRail = use(CanSpanRailContext);
  bridge.spannedRail = use(SpannedRailContext);
  bridge.columnMetrics = use(NativeColumnLayoutMetricsContext);
  return null;
}

it("toggles folded Duo thread columns between spanning the rail and reserving dedicated rail space", () => {
  bridge.foldedRailEdge = "right";
  bridge.fitToScreen = false;
  bridge.edges = undefined;
  bridge.onMetrics = undefined;
  bridge.canSpanRail = false;
  bridge.spannedRail = null;
  bridge.columnMetrics = null;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const expandedMetrics: NativeLayoutMetrics = {
    width: 466,
    height: 678,
    hasHinge: true,
    horizontalSizeClass: "compact",
    verticalBarEdge: "right",
    safeArea: { top: 0, bottom: 20, left: 0, right: 70 },
    reservedRegions: [],
  };
  try {
    act(() =>
      root.render(
        <NativeColumnContent insetHorizontally="exceptRail">
          <Probe />
        </NativeColumnContent>,
      ),
    );
    act(() => bridge.onMetrics?.(expandedMetrics));
    expect(bridge.edges).toEqual(["left"]);
    expect(bridge.canSpanRail).toBe(true);
    expect(bridge.spannedRail).toEqual({ edge: "right", width: 70 });
    expect((bridge.columnMetrics as NativeLayoutMetrics | null)?.safeArea.right).toBe(0);

    // Switching to fit-to-screen reserves the right rail immediately without double-insetting.
    bridge.fitToScreen = true;
    act(() =>
      root.render(
        <NativeColumnContent insetHorizontally="exceptRail">
          <Probe />
        </NativeColumnContent>,
      ),
    );
    expect(bridge.edges).toEqual(["left", "right"]);
    expect(bridge.canSpanRail).toBe(true);
    expect(bridge.spannedRail).toBeNull();
    expect((bridge.columnMetrics as NativeLayoutMetrics | null)?.safeArea.right).toBe(0);

    // Once UIKit lays out the narrower body and the user expands again, window metrics supply
    // the rail width before the wider layout event arrives.
    act(() =>
      bridge.onMetrics?.({
        ...expandedMetrics,
        width: 396,
        safeArea: { top: 0, bottom: 20, left: 0, right: 0 },
      }),
    );
    bridge.fitToScreen = false;
    act(() =>
      root.render(
        <NativeColumnContent insetHorizontally="exceptRail">
          <Probe />
        </NativeColumnContent>,
      ),
    );
    expect(bridge.edges).toEqual(["left"]);
    expect(bridge.canSpanRail).toBe(true);
    expect(bridge.spannedRail).toEqual({ edge: "right", width: 70 });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
