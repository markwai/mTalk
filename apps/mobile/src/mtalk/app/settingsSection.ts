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

/**
 * The top of Settings: start a Settings chat, or review and undo what changed (A1, A9). Each row
 * names its machine; with several machines each gets its own rows. Recent changes is read-only, so
 * it shows without permission to start a thread.
 */
export function useMtalkAppSettingsSections(): { readonly title: string; readonly rows: Row[] }[] {
  const gt = useGT();
  const navigation = useNavigation();
  const targets = useSettingsChatTargets();
  const canStart = useEnvironmentsWithScope(targets, AuthOrchestrationOperateScope);
  const start = useStartSettingsChat();
  if (targets.length === 0) return [];
  return [
    {
      title: gt`Your mTalk App`,
      rows: targets.flatMap(({ project, label }): Row[] => [
        ...(canStart.has(project.environmentId)
          ? [
              {
                id: `MtalkAppAsk:${project.environmentId}`,
                searchId: "MtalkAppAsk",
                icon: "bubble.left" as const,
                label: gt`Ask mTalk`,
                value: label,
                onPress: () => start(project),
              },
            ]
          : []),
        {
          id: `SettingsMtalkAppChanges:${project.environmentId}`,
          searchId: "SettingsMtalkAppChanges",
          icon: "arrow.uturn.backward",
          label: gt`Recent changes`,
          value: label,
          // Not a SettingsRow target: SettingsPageTarget's navigate() union is at its size limit.
          onPress: () =>
            openSettings(navigation, "SettingsMtalkAppChanges", {
              environmentId: project.environmentId,
            }),
        },
      ]),
    },
  ];
}
