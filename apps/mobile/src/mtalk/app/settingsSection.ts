import { useNavigation } from "@react-navigation/native";
import type { ComponentProps } from "react";
import { useGT } from "gt-react-native";

import type { SettingsRow } from "../../features/settings/components/SettingsRow";
import { openSettings } from "../../features/settings/settings-navigation";
import { useStartSettingsChat } from "./useSettingsChat";

type Row = ComponentProps<typeof SettingsRow> & { readonly id: string };

/** The top of Settings: start a Settings chat, or review and undo what it changed (A1, A9). */
export function useMtalkAppSettingsSections(): { readonly title: string; readonly rows: Row[] }[] {
  const gt = useGT();
  const navigation = useNavigation();
  const start = useStartSettingsChat();
  if (start === null) return [];
  return [
    {
      title: gt`Your mTalk App`,
      rows: [
        { id: "MtalkAppAsk", icon: "bubble.left", label: gt`Ask mTalk`, onPress: start },
        {
          id: "SettingsMtalkAppChanges",
          icon: "arrow.uturn.backward",
          label: gt`Recent changes`,
          // Not a SettingsRow target: SettingsPageTarget's navigate() union is at its size limit.
          onPress: () => openSettings(navigation, "SettingsMtalkAppChanges"),
        },
      ],
    },
  ];
}
