import { T, useGT, Var } from "gt-react-native";
import { Pressable } from "react-native";
import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { MachineLoadDot, useMobileMachineLoad } from "../../mtalk/MachineLoadSummary";

import { ConnectionStatusDot } from "../connection/ConnectionStatusDot";

export function DraftEnvironmentControl(props: {
  readonly environmentId?: EnvironmentId | null;
  readonly label: string;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly machineKind: EnvironmentMachineKind;
  readonly disabled: boolean;
  readonly onChooseEnvironment: () => void;
}) {
  const gt = useGT();
  const disconnected = props.connectionState !== "connected";
  const { summary: loadSummary } = useMobileMachineLoad(disconnected ? null : props.environmentId);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        disconnected
          ? gt`Choose environment, ${{ label: props.label }}, Offline`
          : loadSummary
            ? gt`Choose environment, ${{ label: props.label }}, ${{ load: loadSummary }}`
            : gt`Choose environment, ${{ label: props.label }}, Connected`
      }
      disabled={props.disabled}
      onPress={props.onChooseEnvironment}
      className="flex-row items-center gap-1.5 rounded-xl px-3 py-2 active:opacity-65"
    >
      <EnvironmentMachineSymbol
        kind={props.machineKind}
        size={13}
        tintColorClassName="accent-icon-muted"
      />
      <Text className="shrink text-sm text-foreground-muted" numberOfLines={1}>
        <T>
          on <Var>{props.label}</Var>
        </T>
      </Text>
      {disconnected ? (
        <ConnectionStatusDot state="error" pulse={false} size={6} />
      ) : (
        <MachineLoadDot environmentId={props.environmentId} size={6} />
      )}
      <SymbolView name="chevron.right" size={11} tintColorClassName="accent-icon-muted" />
    </Pressable>
  );
}
