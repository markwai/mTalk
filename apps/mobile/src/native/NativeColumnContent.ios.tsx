import { HeaderHeightContext } from "@react-navigation/elements";
import { use, useState, type ReactNode } from "react";
import { View, type ColorValue } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import {
  CanSpanRailContext,
  NativeColumnLayoutMetricsContext,
  SpannedRailContext,
  useFoldedDuoRailEdge,
  useNativeLayoutMetrics,
} from "./native-layout-metrics";
import { useFoldedDuoThreadFitToScreen } from "../mtalk/duoRailLayout";
import type { NativeLayoutMetrics } from "../lib/reserved-regions";
import { NativeLayoutObserver } from "./NativeLayoutObserver";
import {
  NativeWorkspaceTabActivityContext,
  WorkspaceColumnMetricsContext,
} from "./v5-workspace-context";

export function NativeColumnContent(props: {
  readonly children: ReactNode;
  readonly primary?: boolean;
  readonly insetHorizontally?: boolean | "exceptRail";
  readonly backgroundColor?: ColorValue;
  /** Shares this column's metrics across workspace tabs; see `WorkspaceColumnMetricsContext`. */
  readonly column?: string;
}) {
  const tabActivity = use(NativeWorkspaceTabActivityContext);
  const shared = use(WorkspaceColumnMetricsContext);
  const foldedRailEdge = useFoldedDuoRailEdge();
  const windowMetrics = useNativeLayoutMetrics();
  const fitToScreen = useFoldedDuoThreadFitToScreen();
  const canSpanRail = props.insetHorizontally === "exceptRail" && foldedRailEdge !== "none";
  const railEdge = canSpanRail && !fitToScreen ? foldedRailEdge : "none";
  const [measured, setMeasured] = useState<NativeLayoutMetrics | null>(null);
  const onMetrics = (next: NativeLayoutMetrics) => {
    // A hidden tab's insets lack the bars UIKit lays out only for the selected tab.
    if (tabActivity && !tabActivity.isActive()) return;
    setMeasured(next);
    if (props.column !== undefined) shared?.publish(props.column, next);
  };
  const columnMetrics =
    measured ?? (props.column === undefined ? null : (shared?.byColumn.get(props.column) ?? null));
  // UIKit still reports the spanned bar in this body's safe area; pages would inset for it again.
  // When switching back to dedicated rail space, SafeAreaView insets that edge before UIKit
  // reports the narrower metrics, so keep it zeroed here too.
  const metrics =
    columnMetrics === null || !canSpanRail
      ? columnMetrics
      : { ...columnMetrics, safeArea: { ...columnMetrics.safeArea, [foldedRailEdge]: 0 } };
  const spannedRail =
    columnMetrics === null || railEdge === "none"
      ? null
      : {
          edge: railEdge,
          width: columnMetrics.safeArea[railEdge] || windowMetrics?.safeArea[railEdge] || 0,
        };
  return (
    <View
      className={props.primary ? "flex-1 bg-drawer" : "flex-1 bg-screen"}
      style={
        props.backgroundColor === undefined ? undefined : { backgroundColor: props.backgroundColor }
      }
    >
      <SafeAreaProvider style={{ flex: 1 }}>
        <SafeAreaView
          edges={
            props.insetHorizontally === false
              ? []
              : railEdge === "right"
                ? ["left"]
                : railEdge === "left"
                  ? ["right"]
                  : ["left", "right"]
          }
          style={{ flex: 1 }}
        >
          {/* Observe the inset body. UIKit can reserve other columns in its safe area. */}
          <View style={{ flex: 1 }}>
            <NativeLayoutObserver onChange={onMetrics} />
            <NativeColumnLayoutMetricsContext value={metrics}>
              <CanSpanRailContext value={canSpanRail}>
                <SpannedRailContext value={spannedRail}>
                  <HeaderHeightContext value={metrics?.safeArea.top ?? undefined}>
                    {props.children}
                  </HeaderHeightContext>
                </SpannedRailContext>
              </CanSpanRailContext>
            </NativeColumnLayoutMetricsContext>
          </View>
        </SafeAreaView>
      </SafeAreaProvider>
    </View>
  );
}
