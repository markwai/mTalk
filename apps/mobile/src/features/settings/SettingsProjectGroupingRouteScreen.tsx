import { OrganizerSettings } from "../../mtalk/workstreams/OrganizerSettings";
import { msg, useGT, useMessages } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import type { SidebarProjectGroupingMode } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SettingsScreen } from "./components/SettingsScreen";
import {
  mobileProjectGroupingModePatch,
  resolveMobileProjectGroupingSettings,
} from "../../state/project-grouping";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SettingsSection } from "./components/SettingsSection";
import { LanguageSettingsSection } from "./SettingsLanguageRouteScreen";

const GROUPING_OPTIONS: ReadonlyArray<{
  readonly mode: SidebarProjectGroupingMode;
  readonly label: string;
  readonly description: string;
}> = [
  {
    mode: "repository",
    label: msg("Group by repository"),
    description: msg("Matching repositories appear as one project."),
  },
  {
    mode: "repository_path",
    label: msg("Group by repository path"),
    description: msg("Keep monorepo paths separate."),
  },
  {
    mode: "separate",
    label: msg("Keep separate"),
    description: msg("Show every workspace as its own project."),
  },
];

export function SettingsProjectGroupingRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferencesReady = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const preferences = AsyncResult.isSuccess(preferencesResult) ? preferencesResult.value : null;
  const selectedMode = preferences
    ? resolveMobileProjectGroupingSettings(preferences).sidebarProjectGroupingMode
    : null;

  return (
    <SettingsScreen title={gt`General`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection
          title={gt`Sidebar`}
          footer={
            preferences?.boringSidebarEnabled && preferences.workingShelfEnabled !== false
              ? gt`Turn off Boring sidebar in Labs to see the Working section.`
              : undefined
          }
        >
          <SettingsSwitchRow
            icon="target"
            label={gt`Workstreams`}
            subtitle={gt`Group related threads and pull requests by workstream. Saved on this device.`}
            value={preferences?.workstreamsEnabled !== false}
            disabled={!preferencesReady}
            onValueChange={(value) => {
              void savePreferences({ workstreamsEnabled: value });
            }}
          />
          {preferences?.workstreamsEnabled !== false ? <OrganizerSettings /> : null}
          <SettingsSwitchRow
            icon="bolt.circle"
            label={gt`Working section`}
            subtitle={gt`Group working and monitoring threads until they need you. Active threads stay in time order and can’t be moved.`}
            value={preferences?.workingShelfEnabled !== false}
            disabled={!preferencesReady}
            onValueChange={(value) => {
              void savePreferences({ workingShelfEnabled: value });
            }}
          />
        </SettingsSection>
        <SettingsSection title={gt`Project grouping`}>
          {GROUPING_OPTIONS.map((option, index) => (
            <SettingsChoiceRow
              key={option.mode}
              label={m(option.label)}
              description={m(option.description)}
              selected={selectedMode === option.mode}
              separated={index > 0}
              disabled={!preferencesReady}
              onPress={() => {
                void savePreferences(mobileProjectGroupingModePatch(option.mode));
              }}
            />
          ))}
        </SettingsSection>
        <SettingsSection title={gt`New threads`}>
          <SettingsSwitchRow
            icon="square.and.pencil"
            label={gt`Use last project`}
            subtitle={gt`Start new threads in the last project you used on this device.`}
            value={preferences?.useLastProjectForNewThreads !== false}
            disabled={!preferencesReady}
            onValueChange={(value) => {
              void savePreferences({ useLastProjectForNewThreads: value });
            }}
          />
        </SettingsSection>
        <LanguageSettingsSection />
      </ScrollView>
    </SettingsScreen>
  );
}
