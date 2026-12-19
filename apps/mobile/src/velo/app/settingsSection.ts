import { useNavigation } from "@react-navigation/native";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import type { ComponentProps } from "react";
import { useGT } from "gt-react-native";

import type { SettingsRow } from "../../features/settings/components/SettingsRow";
import { openSettings } from "../../features/settings/settings-navigation";
import { useEnvironmentsWithScope } from "../../state/session";
import { useSettingsChatTargets } from "./settingsChatProject";
import { useStartSettingsChat } from "./useSettingsChat";

type Row = ComponentProps<typeof SettingsRow> & { readonly id: string; readonly searchId: string };

/** History is also available to machines with read-only access. */
export function useVeloAppSettingsRows() {
  const gt = useGT();
  const navigation = useNavigation();
  const targets = useSettingsChatTargets();
  const canStart = useEnvironmentsWithScope(targets, AuthOrchestrationOperateScope);
  const start = useStartSettingsChat();
  const askRows: Row[] = [];
  const historyRows: Row[] = [];
  for (const { environmentId, project, label } of targets) {
    if (canStart.has(environmentId)) {
      askRows.push({
        id: `VeloAppAsk:${environmentId}`,
        searchId: "VeloAppAsk",
        icon: "bubble.left",
        label: gt`Ask Velo`,
        value: label,
        onPress: () => start(project),
      });
    }
    historyRows.push({
      id: `SettingsVeloAppChanges:${environmentId}`,
      searchId: "SettingsVeloAppChanges",
      icon: "arrow.uturn.backward",
      label: gt`Recent changes`,
      value: label,
      onPress: () => openSettings(navigation, "SettingsVeloAppChanges", { environmentId }),
    });
  }
  return { askRows, historyRows };
}
