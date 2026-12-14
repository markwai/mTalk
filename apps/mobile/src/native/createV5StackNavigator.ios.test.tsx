import type { ParamListBase, StackNavigationState } from "@react-navigation/native";
import { act, createContext, type ComponentProps, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Stack as NativeStack } from "react-native-screens";
import { expect, it, vi } from "vite-plus/test";

type ScreenProps = ComponentProps<typeof NativeStack.Screen>;
const screens = vi.hoisted(() => new Map<string, ScreenProps>());
const backSwipeGuards = vi.hoisted(() => new Map<string, boolean>());
const preventedRoutesRef = vi.hoisted(() => ({
  current: {} as Record<string, { preventRemove: boolean }>,
}));

vi.mock("react-native", () => ({
  StyleSheet: { flatten: (style: unknown) => style },
  View: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("react-native-screens", () => ({
  Stack: {
    Host: ({ children }: { children?: ReactNode }) => children,
    Screen: (props: ScreenProps) => {
      screens.set(props.screenKey, props);
      return props.children ?? null;
    },
  },
}));
vi.mock("@react-navigation/native", () => ({
  NavigationContext: createContext(undefined),
  NavigationRouteContext: createContext(undefined),
  usePreventRemoveContext: () => ({ preventedRoutes: preventedRoutesRef.current }),
}));
vi.mock("@react-navigation/native-stack", () => ({ NativeStackView: () => null }));
vi.mock("./NativeBackSwipeGuard", () => ({
  NativeBackSwipeGuard: ({ enabled }: { readonly enabled: boolean }) => {
    const lastKey = [...screens.keys()].at(-1);
    if (lastKey) backSwipeGuards.set(lastKey, enabled);
    return null;
  },
}));
vi.mock("./V5StackHeader.ios", () => ({ V5StackHeader: () => null }));
vi.mock("./NativeColumnContent.ios", () => ({ NativeColumnContent: () => null }));
vi.mock("./NativeScrollViewMarker", () => ({
  NativeScrollEdgeEffectsContext: createContext(undefined),
}));

import { V5CardStackView, type V5StackViewProps } from "./createV5StackNavigator.ios";
import { allowsBackSwipeWhenBackHidden } from "./StackHeader";
import { NativeWorkspaceTabActivityContext } from "./v5-workspace-context";

const home = { key: "home", name: "Home" };
const thread = { key: "thread", name: "Thread" };

function fire(
  key: string,
  event: "onWillAppear" | "onDidAppear" | "onWillDisappear" | "onDidDisappear",
) {
  const handler = screens.get(key)?.[event] as (() => void) | undefined;
  if (!handler) throw new Error(`No ${event} for ${key}`);
  act(() => handler());
}

function renderThreadStack(
  tabActive?: boolean,
  options?: {
    readonly home?: Record<string, unknown>;
    readonly thread?: Record<string, unknown>;
    readonly preventedRoutes?: Record<string, { preventRemove: boolean }>;
  },
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  screens.clear();
  backSwipeGuards.clear();
  preventedRoutesRef.current = options?.preventedRoutes ?? {};
  const state: StackNavigationState<ParamListBase> = {
    key: "stack",
    type: "stack",
    stale: false,
    index: 1,
    routeNames: ["Home", "Thread"],
    routes: [home, thread],
    preloadedRoutes: [],
  };
  const navigation = { getState: () => state, emit: vi.fn(), dispatch: vi.fn() };
  const descriptor = (route: typeof home, routeOptions: Record<string, unknown> = {}) => ({
    route,
    navigation,
    options: routeOptions,
    render: () => null,
  });
  const onRootVisibilityChange = vi.fn();
  const onNativePopChange = vi.fn();
  const stack = (
    <V5CardStackView
      {...({
        state,
        navigation,
        descriptors: {
          home: descriptor(home, options?.home),
          thread: descriptor(thread, options?.thread),
        },
        describe: () => descriptor(home),
      } as unknown as V5StackViewProps)}
      onRootVisibilityChange={onRootVisibilityChange}
      onNativePopChange={onNativePopChange}
    />
  );
  const root = createRoot(document.createElement("div"));
  act(() =>
    root.render(
      tabActive === undefined ? (
        stack
      ) : (
        <NativeWorkspaceTabActivityContext value={{ active: tabActive, isActive: () => tabActive }}>
          {stack}
        </NativeWorkspaceTabActivityContext>
      ),
    ),
  );
  return {
    onRootVisibilityChange,
    onNativePopChange,
    [Symbol.dispose]() {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

it("hides the root when a detail card appears, including after a cancelled back swipe", () => {
  using stack = renderThreadStack(true);

  // Cold-start deep link: Home's initial willAppear arrives before the thread's.
  fire("home", "onWillAppear");
  fire("thread", "onWillAppear");
  expect(stack.onRootVisibilityChange).toHaveBeenLastCalledWith(false);

  fire("home", "onWillAppear");
  fire("thread", "onDidAppear");
  expect(stack.onRootVisibilityChange).toHaveBeenLastCalledWith(false);
});

it("enables NativeBackSwipeGuard only on a poppable, unguarded, opted-in screen", () => {
  {
    using _stack = renderThreadStack(true, {
      home: { unstable_allowBackSwipeWhenBackHidden: true },
      thread: { unstable_allowBackSwipeWhenBackHidden: true },
    });
    expect(backSwipeGuards.get("home")).toBe(false);
    expect(backSwipeGuards.get("thread")).toBe(true);
  }
  {
    using _stack = renderThreadStack(true, {
      thread: { headerBackVisible: false },
    });
    expect(backSwipeGuards.get("thread")).toBe(false);
  }
  {
    using _stack = renderThreadStack(true, {
      thread: { unstable_allowBackSwipeWhenBackHidden: true, gestureEnabled: false },
    });
    expect(backSwipeGuards.get("thread")).toBe(false);
  }
  {
    using _stack = renderThreadStack(true, {
      thread: { unstable_allowBackSwipeWhenBackHidden: true },
      preventedRoutes: { thread: { preventRemove: true } },
    });
    expect(backSwipeGuards.get("thread")).toBe(false);
  }
});

it("gates hidden-back swipe eligibility for both card stacks and workspace columns", () => {
  const optedIn = { headerBackVisible: false, unstable_allowBackSwipeWhenBackHidden: true };
  expect(
    allowsBackSwipeWhenBackHidden({
      attached: true,
      canGoBack: true,
      preventRemove: false,
      options: optedIn,
    }),
  ).toBe(true);
  expect(
    allowsBackSwipeWhenBackHidden({
      attached: false,
      canGoBack: true,
      preventRemove: false,
      options: optedIn,
    }),
  ).toBe(false);
  expect(
    allowsBackSwipeWhenBackHidden({
      attached: true,
      canGoBack: false,
      preventRemove: false,
      options: optedIn,
    }),
  ).toBe(false);
  expect(
    allowsBackSwipeWhenBackHidden({
      attached: true,
      canGoBack: true,
      preventRemove: false,
      options: { headerBackVisible: false },
    }),
  ).toBe(false);
  expect(
    allowsBackSwipeWhenBackHidden({
      attached: true,
      canGoBack: true,
      preventRemove: true,
      options: optedIn,
    }),
  ).toBe(false);
  expect(
    allowsBackSwipeWhenBackHidden({
      attached: true,
      canGoBack: true,
      preventRemove: false,
      options: { ...optedIn, gestureEnabled: false },
    }),
  ).toBe(false);
});
