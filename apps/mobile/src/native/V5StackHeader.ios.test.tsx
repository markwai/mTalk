import type { NativeStackHeaderItem } from "@react-navigation/native-stack";
import { act, use } from "react";
import { createRoot } from "react-dom/client";
import type { StackHeaderConfigProps } from "react-native-screens";
import { expect, it, vi } from "vite-plus/test";
import { HeaderItemsWidthContext } from "./header-items-width";

const bridge = vi.hoisted(() => ({
  ios: undefined as StackHeaderConfigProps["ios"],
  itemsWidth: null as number | null,
  deviceType: "phone" as "phone" | "duo-folded" | "duo-unfolded" | "pad",
  metrics: null as {
    width: number;
    height: number;
    horizontalSizeClass: "compact" | "regular";
    verticalBarEdge: "none" | "left" | "right";
  } | null,
  keyboardVisible: false,
}));

vi.mock("react-native", () => ({ StyleSheet: { flatten: (style: unknown) => style } }));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardController: { dismiss: vi.fn() },
  useKeyboardState: () => bridge.keyboardVisible,
}));
vi.mock("../lib/useMobileNavigationTheme", () => ({
  useMobileNavigationTheme: () => ({ colors: { card: "white" } }),
}));
vi.mock("./native-layout-metrics", () => ({
  useDeviceType: () => bridge.deviceType,
  useNativeLayoutMetrics: () => bridge.metrics,
}));
vi.mock("react-native-screens", () => ({
  Stack: {
    HeaderConfig: ({ ios }: StackHeaderConfigProps) => {
      bridge.ios = ios;
      bridge.itemsWidth = use(HeaderItemsWidthContext);
      return null;
    },
  },
}));

import { V5StackHeader } from "./V5StackHeader.ios";

it.each(["leadingItems", "trailingItems", "toolbarItems"] as const)(
  "updates native enabled state after permissions change in %s",
  (placement) => {
    bridge.ios = undefined;
    bridge.deviceType = "phone";
    bridge.metrics = null;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(document.createElement("div"));
    const onPress = () => {};
    try {
      for (const disabled of [true, false, undefined, true]) {
        const items: NativeStackHeaderItem[] = [
          { type: "button", label: "Files", disabled, onPress },
          {
            type: "menu",
            label: "Terminal",
            disabled,
            menu: { items: [{ type: "action", label: "Open terminal", onPress }] },
          },
        ];
        act(() =>
          root.render(
            <V5StackHeader
              canGoBack={false}
              options={{
                unstable_headerLeftItems: () => (placement === "leadingItems" ? items : []),
                unstable_headerRightItems: () => (placement === "trailingItems" ? items : []),
                unstable_headerToolbarItems: () => (placement === "toolbarItems" ? items : []),
              }}
            />,
          ),
        );
        const nativeItems = (bridge.ios as StackHeaderConfigProps["ios"])?.[placement];
        expect(nativeItems).toHaveLength(2);
        for (const item of nativeItems ?? []) {
          if (item.type !== "item" || "render" in item)
            throw new Error("Expected a native bar item");
          // RNSHeaderContentFactory sets UIBarButtonItem.enabled to !item.disabled.
          expect(!item.disabled).toBe(!disabled);
        }
      }
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  },
);

it("keeps primary toolbar items in the folded Duo vertical bottom bar while folding detail toolbar items into trailing", () => {
  bridge.ios = undefined;
  bridge.deviceType = "duo-folded";
  bridge.metrics = {
    width: 466,
    height: 678,
    horizontalSizeClass: "compact",
    verticalBarEdge: "right",
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const onPress = () => {};
  const tabs: NativeStackHeaderItem[] = [{ type: "button", label: "Chats", onPress }];
  const actions: NativeStackHeaderItem[] = [{ type: "button", label: "Compose", onPress }];
  try {
    act(() =>
      root.render(
        <V5StackHeader
          canGoBack={false}
          column="primary"
          options={{
            unstable_headerRightItems: () => tabs,
            unstable_headerToolbarItems: () => actions,
          }}
        />,
      ),
    );
    const primaryIos = bridge.ios as StackHeaderConfigProps["ios"];
    expect(primaryIos?.trailingItems).toHaveLength(1);
    expect(primaryIos?.toolbarItems).toHaveLength(1);

    act(() =>
      root.render(
        <V5StackHeader
          canGoBack
          column="detail"
          options={{
            unstable_headerRightItems: () => tabs,
            unstable_headerToolbarItems: () => actions,
          }}
        />,
      ),
    );
    const detailIos = bridge.ios as StackHeaderConfigProps["ios"];
    expect(detailIos?.trailingItems).toHaveLength(3);
    expect(detailIos?.toolbarItems).toHaveLength(0);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("does not subtract vertical-rail items from title itemsWidth on folded Duo", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const onPress = () => {};
  const fourButtons: NativeStackHeaderItem[] = [
    { type: "button", label: "Chats", onPress },
    { type: "button", label: "PRs", onPress },
    { type: "button", label: "Usage", onPress },
    { type: "button", label: "Settings", onPress },
  ];
  try {
    bridge.deviceType = "duo-folded";
    bridge.metrics = {
      width: 466,
      height: 678,
      horizontalSizeClass: "compact",
      verticalBarEdge: "right",
    };
    act(() =>
      root.render(
        <V5StackHeader
          canGoBack={false}
          column="primary"
          options={{ unstable_headerRightItems: () => fourButtons }}
        />,
      ),
    );
    expect(bridge.itemsWidth).toBe(32);

    bridge.deviceType = "phone";
    bridge.metrics = null;
    act(() =>
      root.render(
        <V5StackHeader
          canGoBack={false}
          column="primary"
          options={{ unstable_headerRightItems: () => fourButtons }}
        />,
      ),
    );
    expect(bridge.itemsWidth).toBe(32 + 4 * 44);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("hides folded Duo rail items while keeping keyboard dismiss available", () => {
  bridge.ios = undefined;
  bridge.deviceType = "duo-folded";
  bridge.metrics = {
    width: 466,
    height: 678,
    horizontalSizeClass: "compact",
    verticalBarEdge: "right",
  };
  bridge.keyboardVisible = true;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const onPress = () => {};
  try {
    act(() =>
      root.render(
        <V5StackHeader
          canGoBack
          column="detail"
          options={{
            unstable_hideHeaderItems: true,
            unstable_headerRightItems: () => [{ type: "button", label: "More", onPress }],
            unstable_headerToolbarItems: () => [{ type: "button", label: "Compose", onPress }],
          }}
        />,
      ),
    );
    const withKeyboard = (bridge.ios as StackHeaderConfigProps["ios"])?.trailingItems ?? [];
    expect(withKeyboard).toHaveLength(2);
    expect(withKeyboard.map((item) => item.id)).toEqual([
      "dismiss-keyboard",
      "dismiss-keyboard-space",
    ]);

    bridge.keyboardVisible = false;
    act(() =>
      root.render(
        <V5StackHeader
          canGoBack
          column="detail"
          options={{
            unstable_hideHeaderItems: true,
            unstable_headerRightItems: () => [{ type: "button", label: "More", onPress }],
            unstable_headerToolbarItems: () => [{ type: "button", label: "Compose", onPress }],
          }}
        />,
      ),
    );
    const hiddenIos = bridge.ios as StackHeaderConfigProps["ios"];
    expect(hiddenIos?.trailingItems).toHaveLength(0);
    expect(hiddenIos?.toolbarItems).toHaveLength(0);
  } finally {
    bridge.keyboardVisible = false;
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
