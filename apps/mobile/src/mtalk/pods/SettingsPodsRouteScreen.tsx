import { useAtomValue } from "@effect/atom-react";
import { podOrganizerOptions } from "@t3tools/client-runtime/mtalk/pods";
import {
  DEFAULT_POD_SORT_ORDER,
  type EnvironmentId,
  type PodOrganizerStatus,
  type PodSortOrder,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SettingsScreen } from "../../features/settings/components/SettingsScreen";
import { SettingsSection } from "../../features/settings/components/SettingsSection";
import { SettingsSwitchRow } from "../../features/settings/components/SettingsSwitchRow";
import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  mobilePodOrganizerAtom,
  mobilePodStatusesAtom,
  mobilePodsOrganizingAtom,
  refreshMobilePodStatuses,
  triggerMobilePodAutoGroup,
} from "./state";

export function SettingsPodsRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferencesReady = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const preferences = AsyncResult.isSuccess(preferencesResult) ? preferencesResult.value : null;
  const enabled = preferences?.workstreamsEnabled !== false;
  const podSortOrder: PodSortOrder = preferences?.podSortOrder ?? DEFAULT_POD_SORT_ORDER;

  const statuses = useAtomValue(mobilePodStatusesAtom);
  const organizing = useAtomValue(mobilePodsOrganizingAtom);
  const { presentationById } = useEnvironments();
  const organizerId = useAtomValue(mobilePodOrganizerAtom);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes organizer statuses on screen open
  useEffect(() => {
    if (enabled) void refreshMobilePodStatuses();
  }, [enabled]);

  const connectedMachines = [...statuses].filter(
    ([id, status]) =>
      status.mode !== undefined && presentationById.get(id)?.connection.phase === "connected",
  );

  const onAutoGroupNow = async () => {
    const res = await triggerMobilePodAutoGroup();
    if (res.error === "no-organizer") {
      Dialog.alert(gt`Could not auto-group Pods`, gt`No connected organizer machine.`);
    } else if (res.error) {
      Dialog.alert(gt`Could not auto-group Pods`, gt`Check your connection and try again.`);
    } else if (res.placedCount > 0) {
      Dialog.alert(gt`Pods updated`, gt`Grouped ${{ count: res.placedCount }} threads into Pods.`);
    } else {
      Dialog.alert(gt`Pods up to date`, gt`No new Pod groupings found.`);
    }
  };

  return (
    <SettingsScreen title={gt`Pods`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection title={gt`Pods`}>
          <SettingsSwitchRow
            icon="square.grid.2x2"
            label={gt`Enable Pods`}
            subtitle={gt`Show the Threads / Pods toggle at the top of Chats with automatic topic grouping and a top-level orchestrator chat per Pod.`}
            value={enabled}
            disabled={!preferencesReady}
            onValueChange={(value) => {
              void savePreferences({ workstreamsEnabled: value });
            }}
          />
          {enabled ? (
            <View className="flex-row items-center justify-between gap-3 px-4 py-3">
              <View className="flex-1">
                <Text className="text-base font-t3-medium text-foreground">
                  {gt`Pod sort order`}
                </Text>
                <Text className="text-xs text-foreground-muted">
                  {gt`Sort strictly by recent finished work, or pin unread and needs-you Pods above read ones.`}
                </Text>
              </View>
              <Menu
                actions={[
                  {
                    id: "recent_done",
                    title: gt`Recent done`,
                    state: podSortOrder === "recent_done" ? "on" : "off",
                  },
                  {
                    id: "unread_first",
                    title: gt`Unread first`,
                    state: podSortOrder === "unread_first" ? "on" : "off",
                  },
                ]}
                onPressAction={({ nativeEvent }) => {
                  if (nativeEvent.event === "recent_done" || nativeEvent.event === "unread_first") {
                    void savePreferences({ podSortOrder: nativeEvent.event });
                  }
                }}
              >
                <Pressable
                  disabled={!preferencesReady}
                  className="rounded-lg border border-border bg-surface-subtle px-3 py-1.5"
                >
                  <Text className="text-xs font-t3-medium text-foreground">
                    {podSortOrder === "unread_first" ? gt`Unread first` : gt`Recent done`}
                  </Text>
                </Pressable>
              </Menu>
            </View>
          ) : null}
          {enabled && organizerId ? (
            <Pressable
              disabled={organizing}
              onPress={() => void onAutoGroupNow()}
              className="flex-row items-center justify-between px-4 py-3"
            >
              <View className="flex-1 pr-3">
                <Text className="text-base font-t3-medium text-foreground">
                  {gt`Auto-group now`}
                </Text>
                <Text className="text-xs text-foreground-muted">
                  {gt`Run PR/branch rules and topic clustering across ungrouped threads.`}
                </Text>
              </View>
              {organizing ? <ActivityIndicator size="small" /> : null}
            </Pressable>
          ) : null}
        </SettingsSection>

        {enabled ? (
          <SettingsSection title={gt`Automatic grouping`}>
            {connectedMachines.length === 0 ? (
              <View className="px-4 py-3">
                <Text className="text-xs text-foreground-muted">
                  {gt`Connect a machine to configure Auto or Manual topic grouping.`}
                </Text>
              </View>
            ) : (
              connectedMachines.map(([id, status]) => (
                <MachinePodOrganizerMobileRow
                  key={id}
                  environmentId={id}
                  status={status}
                  machine={presentationById.get(id)?.entry.target.label ?? id}
                  active={organizerId === id}
                />
              ))
            )}
          </SettingsSection>
        ) : null}
      </ScrollView>
    </SettingsScreen>
  );
}

function MachinePodOrganizerMobileRow({
  environmentId,
  status,
  machine,
  active,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: PodOrganizerStatus;
  readonly machine: string;
  readonly active: boolean;
}) {
  const gt = useGT();
  const { options, selected, summary, warning } = podOrganizerOptions(status, useMessages());
  const canEdit = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [saving, setSaving] = useState(false);

  const label = active
    ? gt`Topic grouping · ${{ machine }} (Active)`
    : gt`Topic grouping · ${{ machine }}`;
  const current = options.find((o) => o.id === selected)?.label ?? status.model ?? gt`Unavailable`;

  return (
    <View className="gap-1.5 px-4 py-3">
      <Text className="text-sm font-t3-medium text-foreground">{label}</Text>
      <Text className="text-xs text-foreground-muted">{summary}</Text>
      {canEdit ? (
        <>
          <Text className="text-xs text-foreground-muted">{warning}</Text>
          <Menu
            title={label}
            actions={options.map((o) => ({
              id: o.id,
              title: o.label,
              state: o.id === selected ? "on" : "off",
            }))}
            onPressAction={({ nativeEvent }) => {
              const option = options.find((o) => o.id === nativeEvent.event);
              if (!option || saving || option.id === selected) return;
              setSaving(true);
              void update({
                environmentId,
                input: { patch: { workstreamModelSelection: option.value } },
              }).finally(() => {
                setSaving(false);
                void refreshMobilePodStatuses();
              });
            }}
          >
            <Pressable disabled={saving} className="mt-1 rounded-lg bg-surface-subtle px-3 py-2">
              <Text className="text-xs font-t3-medium text-foreground" numberOfLines={2}>
                {current}
              </Text>
            </Pressable>
          </Menu>
        </>
      ) : null}
    </View>
  );
}
