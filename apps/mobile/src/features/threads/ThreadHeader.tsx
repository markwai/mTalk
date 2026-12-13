import { useGT, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { CommonActions, StackActions, useIsFocused, useNavigation } from "@react-navigation/native";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { use, useLayoutEffect } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { readWorkstreamTag } from "@t3tools/client-runtime/mtalk/workstreams";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { environmentThreadShells } from "../../state/threads";
import { isExcludedWorkstreamShell } from "../../mtalk/workstreams/logic";
import { workstreamsEnabledAtom } from "../../mtalk/workstreams/state";
import { serverEnvironment } from "../../state/server";
import { shellEnvironment } from "../../state/shell";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

import { AppBar } from "../../components/ui/AppBar";
import { Toolbar } from "../../components/ui/Toolbar";
import {
  useFoldedDuoThreadFitToScreen,
  useToggleFoldedDuoThreadFitToScreen,
} from "../../mtalk/duoRailLayout";
import { useCanSpanRail, useSpannedRail } from "../../native/native-layout-metrics";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { ThreadRailVisibilityContext } from "./ThreadRailVisibilityContext";
import { useWorkspaceTabControls } from "../layout/workspace/WorkspaceTabsContext";
import type { AppBarAction, AppBarMenu } from "../../components/ui/AppBar.types";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import type { ThreadInspectorMode } from "./thread-inspector-navigation";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";
import {
  threadTerminalMenu,
  useThreadGitMenuDefinition,
  type ThreadGitControlsProps,
} from "./ThreadGitControls";

const EMPTY_THREAD_SHELL_ATOM =
  Atom.make<
    ReturnType<typeof environmentThreadShells.threadShellAtom> extends Atom.Atom<infer T>
      ? T
      : never
  >(null);

export function ThreadHeader(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly subtitleAccent?: boolean;
  readonly gitControls: ThreadGitControlsProps;
  readonly onReturnToThread?: () => void;
  readonly draft?: boolean;
  readonly hasThreadCwd: boolean;
  readonly cwd: string | null;
  readonly inspectorMode: ThreadInspectorMode | null;
  readonly onOpenFilesInspector: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const goBack = useWorkspaceBackNavigation();
  const navigation = useNavigation();
  const canSpanRail = useCanSpanRail();
  const spansRail = useSpannedRail() !== null;
  const fitToScreen = useFoldedDuoThreadFitToScreen();
  const toggleFitToScreen = useToggleFoldedDuoThreadFitToScreen();
  const railHidden = use(ThreadRailVisibilityContext)?.hidden ?? false;
  const focused = useIsFocused();
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const hideStatusBar = spansRail && railHidden && focused && tabActive;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- iOS reads the status bar from the route, outside the tab's header options
  useLayoutEffect(() => {
    if (!hideStatusBar) return;
    navigation.setOptions({ statusBarHidden: true });
    return () => navigation.setOptions({ statusBarHidden: false });
  }, [hideStatusBar, navigation]);
  const workspaceTabs = useWorkspaceTabControls();
  const { toggleAuxiliaryPane, startNewTask } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const gitMenu = useThreadGitMenuDefinition(props.gitControls);
  const terminalMenu = threadTerminalMenu(props.gitControls, m);
  const environmentId = EnvironmentId.make(String(props.gitControls.environmentId));
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const workstreamsEnabled = useAtomValue(workstreamsEnabledAtom);
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  const filesVisible = props.inspectorMode === "files" && panes.auxiliaryPaneVisible;
  // A folded Duo thread has no workspace tabs beside it, whether it spans or reserves the rail.
  const actions: AppBarAction[] = canSpanRail
    ? [
        {
          accessibilityLabel: gt`Search threads`,
          icon: "magnifyingglass",
          onPress: () => {
            const atList = navigation.getState()?.routes[0]?.name === "Home";
            navigation.dispatch(
              atList
                ? StackActions.popToTop()
                : CommonActions.reset({ index: 0, routes: [{ name: "Home" }] }),
            );
            // A draft that is sending refuses to leave; its tab and search stay as they are.
            if (navigation.isFocused()) return;
            workspaceTabs?.dispatch({
              type: "scroll",
              tab: "threads",
              offset: workspaceTabs.getScrollOffset("threads"),
            });
            workspaceTabs?.dispatch({ type: "select", tab: "threads" });
            // The list focuses an active search itself once it is back on screen.
            workspaceTabs?.dispatch({ type: "search", tab: "threads" });
          },
        },
        ...(props.draft
          ? []
          : [
              {
                accessibilityLabel: gt`New task`,
                icon: "square.and.pencil" as const,
                onPress: startNewTask,
              },
            ]),
      ]
    : [];
  if (props.hasThreadCwd) {
    actions.push({
      accessibilityLabel: filesVisible ? gt`Close files` : gt`Open files`,
      icon: "folder",
      selected: filesVisible,
      disabled: !props.gitControls.canOpenFiles,
      separateBackground: false,
      onPress: filesVisible ? toggleAuxiliaryPane : props.onOpenFilesInspector,
    });
  }
  if (props.cwd && serverConfig?.availableEditors.includes("devin")) {
    actions.push({
      accessibilityLabel: gt`Open in ${{ editor: "Devin" }}`,
      icon: "desktopcomputer",
      subtitle: serverConfig.environment.label,
      overflowOnly: true,
      disabled: !canOperate,
      onPress: async () => {
        if (!props.cwd || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
          return;
        const result = await openInEditor({
          environmentId,
          input: { cwd: props.cwd, editor: "devin" },
        });
        if (AsyncResult.isFailure(result)) {
          Dialog.alert(gt`Open in ${{ editor: "Devin" }}`, String(Cause.squash(result.cause)));
        }
      },
    });
  }
  actions.push({
    accessibilityLabel: gt({ context: "screen title" })`Usage`,
    icon: "chart.bar.xaxis",
    overflowOnly: true,
    onPress: () => navigation.dispatch(StackActions.push("SettingsUsage")),
  });
  const threadShellRef =
    !props.draft && workstreamsEnabled && props.gitControls.threadId
      ? scopeThreadRef(environmentId, ThreadId.make(String(props.gitControls.threadId)))
      : null;
  const threadShell = useAtomValue(
    threadShellRef
      ? environmentThreadShells.threadShellAtom(threadShellRef)
      : EMPTY_THREAD_SHELL_ATOM,
  );
  if (threadShellRef && (!threadShell || !isExcludedWorkstreamShell(threadShell))) {
    const currentWs = readWorkstreamTag(threadShell?.source.tags ?? []);
    actions.push({
      accessibilityLabel: gt`Move to workstream…`,
      icon: "target",
      subtitle: typeof currentWs === "string" ? currentWs : undefined,
      overflowOnly: true,
      disabled: !canOperate,
      onPress: () => {
        navigation.navigate("WorkstreamOrganize", {
          threads: [
            {
              environmentId: String(threadShellRef.environmentId),
              threadId: String(threadShellRef.threadId),
            },
          ],
          ...(typeof currentWs === "string" ? { currentName: currentWs } : {}),
        });
      },
    });
  }
  const menus = [gitMenu, terminalMenu].filter((menu): menu is AppBarMenu => menu !== null);
  const duoRailLayoutToggle = canSpanRail ? (
    <Toolbar.Button
      identifier="duo-rail-layout-toggle"
      accessibilityLabel={
        fitToScreen
          ? gt({ context: "button to expand thread over the iPhone Duo rail" })`Expand`
          : gt`Fit to screen`
      }
      icon={
        fitToScreen ? "arrow.up.left.and.arrow.down.right" : "arrow.down.right.and.arrow.up.left"
      }
      onPress={toggleFitToScreen}
      separateBackground
    />
  ) : undefined;

  return (
    <AppBar
      title={props.title}
      subtitle={props.subtitle}
      subtitleAccent={props.subtitleAccent}
      onBackToList={goBack}
      backInSplitView={
        props.onReturnToThread
          ? {
              accessibilityLabel: gt`Return to chat`,
              icon: "chevron.left",
              onPress: props.onReturnToThread,
            }
          : undefined
      }
      actions={actions}
      menus={menus}
      trailing={duoRailLayoutToggle}
      nativeHeaderItemsHidden={spansRail && railHidden}
      nativeHeaderMinimizationBehavior={canSpanRail && fitToScreen ? "never" : "onScrollUp"}
      hideBottomBorder
    />
  );
}
