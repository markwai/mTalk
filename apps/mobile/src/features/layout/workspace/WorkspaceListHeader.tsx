import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef } from "react";
import type { SearchBarCommands } from "react-native-screens";

import { useAppWindowId } from "../../../lib/appWindows";
import {
  consumeShortcutSearchRequest,
  shortcutSearchRequestAtom,
} from "../../shortcuts/shortcutRequests";

import { NativeStackScreenOptions } from "../../../native/StackHeader";
import { useHardwareKeyboardCommand } from "../../keyboard/hardwareKeyboardCommands";
import { getConnectionAwareBrandHeaderOptions } from "./brand-header-options";
import { createWorkspaceListHeaderItems } from "./workspace-list-header-items";
import { useThreadSearchHistory } from "../../home/useThreadSearchHistory";
import {
  workspaceListFilterIcon,
  type WorkspaceListHeaderProps,
} from "./WorkspaceListHeader.types";

export function WorkspaceListHeader(props: WorkspaceListHeaderProps) {
  return props.sidebar ? <SidebarColumnHeader {...props} sidebar={props.sidebar} /> : null;
}

function SidebarColumnHeader(
  props: WorkspaceListHeaderProps & {
    readonly sidebar: NonNullable<WorkspaceListHeaderProps["sidebar"]>;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const windowId = useAppWindowId();
  const shortcutSearchRequest = useAtomValue(shortcutSearchRequestAtom);
  const { search, sidebar } = props;
  const searchBarRef = useRef<SearchBarCommands>(null);
  const searchHistory = useThreadSearchHistory(
    (query) => {
      searchBarRef.current?.setText(query);
      search.onChangeText(query);
      searchBarRef.current?.focus();
    },
    () => {
      searchBarRef.current?.setText("");
      search.onChangeText("");
    },
  );
  useHardwareKeyboardCommand("focusSearch", () => {
    const focus = () => searchBarRef.current?.focus();
    if (!sidebar.visible) {
      sidebar.onRequestVisibility();
      // Focus once the revealed sidebar has slid in.
      setTimeout(focus, 240);
    } else {
      focus();
    }
    return true;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the sidebar search bar when a Home Screen Search quick action lands on Chats
  useEffect(() => {
    if (
      !shortcutSearchRequest ||
      shortcutSearchRequest.tab !== "threads" ||
      (shortcutSearchRequest.windowId !== null && shortcutSearchRequest.windowId !== windowId)
    ) {
      return;
    }
    if (!consumeShortcutSearchRequest(shortcutSearchRequest.id)) return;
    const focus = () => searchBarRef.current?.focus();
    if (!sidebar.visible) {
      sidebar.onRequestVisibility();
      const timer = setTimeout(focus, 240);
      return () => clearTimeout(timer);
    }
    const frame = requestAnimationFrame(focus);
    return () => cancelAnimationFrame(frame);
  }, [shortcutSearchRequest, sidebar, windowId]);
  const items = createWorkspaceListHeaderItems({
    filter: {
      accessibilityLabel: gt`Filter threads`,
      icon: workspaceListFilterIcon(props.filter.customized),
      title: gt`Thread list options`,
      items: [
        ...props.filter.items,
        ...(searchHistory.menu
          ? [
              {
                id: "search-history",
                title: searchHistory.menu.title,
                items: searchHistory.menu.items,
              },
            ]
          : []),
      ],
    },
    onOpenSettings: props.onOpenSettings,
    resolve: m,
  });

  return (
    <NativeStackScreenOptions
      optionsVersion={[items, sidebar.width]}
      options={{
        ...getConnectionAwareBrandHeaderOptions({
          headerWidth: sidebar.width,
          trailingItemCount: items.length,
          onOpenEnvironments: props.onOpenEnvironments,
          fallbackTitleStyle: { fontSize: 18, fontWeight: "800" },
          resolve: m,
        }),
        headerSearchBarOptions: {
          ref: searchBarRef,
          autoCapitalize: "none",
          hideNavigationBar: false,
          hideWhenScrolling: false,
          obscureBackground: false,
          placeholder: search.placeholder,
          placement: "stacked",
          onCancelButtonPress: () => {
            searchHistory.remember(search.value);
            search.onChangeText("");
          },
          onChangeText: (event) => search.onChangeText(event.nativeEvent.text),
          onSearchButtonPress: () => searchHistory.remember(search.value),
        },
        unstable_headerRightItems: () => items,
      }}
    />
  );
}
