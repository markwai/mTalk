import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";
import { ActivityIndicator, Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  mobileChatsViewAtom,
  mobilePodAreasAtom,
  mobilePodsOrganizingAtom,
  podsEnabledAtom,
  refreshMobilePodStatuses,
  triggerMobilePodAutoGroup,
  type MobileChatsView,
} from "./state";

export function PodSegmentedSwitch() {
  const gt = useGT();
  const enabled = useAtomValue(podsEnabledAtom);
  const view = useAtomValue(mobileChatsViewAtom);
  const organizing = useAtomValue(mobilePodsOrganizingAtom);

  if (!enabled) return null;

  const setView = (next: MobileChatsView) => {
    appAtomRegistry.set(mobileChatsViewAtom, next);
    if (next === "areas" && appAtomRegistry.get(mobilePodAreasAtom).length === 0) {
      void refreshMobilePodStatuses();
    }
  };

  const onAutoGroup = async () => {
    const res = await triggerMobilePodAutoGroup();
    if (res.error === "no-organizer") {
      Dialog.alert(gt`Could not auto-group Pods`, gt`No connected organizer machine.`);
    } else if (res.error) {
      Dialog.alert(gt`Could not auto-group Pods`, gt`Check your connection and try again.`);
    } else if (res.placedCount > 0) {
      Dialog.alert(gt`Pods updated`, gt`Grouped ${{ count: res.placedCount }} threads into Pods.`);
    } else if (res.ran && res.areasCount > 0) {
      Dialog.alert(gt`Areas updated`, gt`Organized into ${{ count: res.areasCount }} Areas.`);
    } else {
      Dialog.alert(gt`Pods up to date`, gt`No new Pod groupings found.`);
    }
  };

  return (
    <View className="flex-row items-center gap-2 px-4 pt-1 pb-2">
      <View
        className="flex-1 flex-row rounded-lg bg-surface-subtle p-0.5"
        accessibilityRole="tablist"
      >
        {(
          [
            ["areas", gt`Areas`],
            ["pods", gt`Pods`],
            ["threads", gt`Threads`],
          ] as const
        ).map(([id, label]) => {
          const active = view === id;
          return (
            <Pressable
              key={id}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              onPress={() => setView(id)}
              className={`flex-1 items-center justify-center rounded-md py-1.5 ${
                active ? "bg-surface" : ""
              }`}
            >
              <Text
                className={`text-xs font-t3-medium ${
                  active ? "text-foreground" : "text-foreground-muted"
                }`}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {view === "pods" || view === "areas" ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Auto-group Pods & Areas now`}
          disabled={organizing}
          onPress={() => void onAutoGroup()}
          className="h-8 items-center justify-center rounded-lg bg-surface-subtle px-2.5"
        >
          {organizing ? (
            <ActivityIndicator size="small" />
          ) : (
            <Text className="text-xs font-t3-medium text-foreground">{gt`Auto`}</Text>
          )}
        </Pressable>
      ) : null}
    </View>
  );
}
