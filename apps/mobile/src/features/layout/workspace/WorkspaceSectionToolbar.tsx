import { createContext, type ReactNode } from "react";
import { useGT, useMessages } from "gt-react-native";
import { useActiveNewTask } from "../../../state/active-new-task";
import { selectedNavigationTab, visibleNavigationTabs } from "./navigation-tab-order";
import { Toolbar } from "../../../components/ui/Toolbar";
import { useControlTheme } from "../../../components/ui/useControlTheme";
import {
  NAVIGATION_TAB_ICONS,
  WORKSPACE_TAB_LABELS,
  useNavigationTabOrder,
  useHiddenNavigationTabs,
} from "./navigation-tabs";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";
import {
  useFloatingWorkspaceTabs,
  useFoldedDuoRailTabs,
  useSidebarWorkspaceTabs,
} from "./useSystemWorkspaceTabBar";
import { useWorkspaceCompose } from "./useWorkspaceCompose";

const PULL_REQUEST_ICON = require("../../../../assets/icons/pull-request.png");
const ISSUE_ICON = require("../../../../assets/icons/issue.png");

export function useWorkspaceTabToolbarButtons(options?: { readonly reversed?: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  const workspace = useWorkspaceTabs();
  const selectTab = useSelectWorkspaceTab();
  const selectedTint = useControlTheme().colors["--color-primary"];
  if (!workspace) return null;
  const selected = selectedNavigationTab(
    order,
    workspace.state.selectedTab,
    workspace.settingsOpen,
    hidden,
  );
  const buttons = [
    ...visibleNavigationTabs(order, hidden).map((tab) => (
      <Toolbar.Button
        key={tab}
        identifier={`workspace-tab-${tab}`}
        accessibilityLabel={m(WORKSPACE_TAB_LABELS[tab])}
        icon={
          tab === "pullRequests"
            ? { type: "image", source: PULL_REQUEST_ICON, tinted: true }
            : tab === "issues"
              ? { type: "image", source: ISSUE_ICON, tinted: true }
              : tab === "threads" && selected === "threads"
                ? "text.bubble.fill"
                : NAVIGATION_TAB_ICONS[tab]
        }
        tintColor={selected === tab ? selectedTint : undefined}
        onPress={() => selectTab(tab)}
      />
    )),
    <Toolbar.Button
      key="settings"
      identifier="workspace-tab-settings"
      accessibilityLabel={gt`Settings`}
      icon="gearshape"
      tintColor={selected === "settings" ? selectedTint : undefined}
      onPress={() => selectTab("settings")}
    />,
  ];
  return options?.reversed ? [...buttons].reverse() : buttons;
}

export function useSectionHeaderCompose() {
  const sidebarTabs = useSidebarWorkspaceTabs();
  const floatingTabs = useFloatingWorkspaceTabs();
  const compose = useWorkspaceCompose();
  const activeNewTask = useActiveNewTask();
  return compose !== null && sidebarTabs !== "picker" && !floatingTabs && activeNewTask === null
    ? compose
    : null;
}

/**
 * Provided by the workspace shell around a full-page tab whose own `AppBar` owns the header
 * (such as Usage), so `AppBar` can place the tab pill in the upper folded-Duo rail and move page
 * actions to the lower rail without leaking device checks into feature screens.
 */
export const WorkspaceRailTabsContext = createContext<{
  readonly foldedRail: boolean;
  readonly tabs: ReactNode;
} | null>(null);

export function WorkspaceRailTabsProvider(props: { readonly children: ReactNode }) {
  const foldedRail = useFoldedDuoRailTabs();
  const tabs = useWorkspaceTabToolbarButtons({ reversed: true });
  return (
    <WorkspaceRailTabsContext value={{ foldedRail, tabs: foldedRail ? tabs : null }}>
      {props.children}
    </WorkspaceRailTabsContext>
  );
}

export function WorkspaceSectionToolbar({
  showCompose = true,
}: {
  readonly showCompose?: boolean;
}) {
  const sidebarTabs = useSidebarWorkspaceTabs();
  const foldedRailTabs = useFoldedDuoRailTabs();
  const compose = useSectionHeaderCompose();
  const tabButtons = useWorkspaceTabToolbarButtons({ reversed: foldedRailTabs });
  const composeButton =
    showCompose && compose !== null ? (
      <Toolbar.Button
        identifier="workspace-compose"
        accessibilityLabel={compose.label}
        icon="square.and.pencil"
        onPress={compose.onPress}
        separateBackground
      />
    ) : null;
  return (
    <>
      {foldedRailTabs ? (
        <Toolbar placement="right">{tabButtons}</Toolbar>
      ) : composeButton ? (
        <Toolbar placement="right">{composeButton}</Toolbar>
      ) : null}
      {/* Keep the bottom toolbar mounted so unfolding after folded prewarm clears stale items. */}
      <Toolbar placement="bottom">
        {foldedRailTabs ? composeButton : sidebarTabs === "toolbar" ? tabButtons : null}
      </Toolbar>
    </>
  );
}
