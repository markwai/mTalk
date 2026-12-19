import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { buildPodAreaViews } from "@t3tools/client-runtime/velo/podAreas";
import { isPodThreadAttention, isPodThreadWorking } from "@t3tools/client-runtime/velo/pods";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { appAtomRegistry } from "../../state/atom-registry";
import { PodNotificationCountBadge } from "./PodNotificationBadge";
import {
  mobileChatsViewAtom,
  mobileCollapsedAreaIdsAtom,
  mobilePodAreasAtom,
  podSortOrderAtom,
  toggleMobileCollapsedAreaId,
} from "./state";

export function MobileAreasList({
  activeThreads,
  orchestratorsByGroupId,
  projects,
  onOpenPod,
  onOpenThread,
}: {
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly orchestratorsByGroupId: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly projects: readonly EnvironmentProject[];
  readonly onOpenPod: (groupId: string) => void;
  readonly onOpenThread: (thread: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  const areas = useAtomValue(mobilePodAreasAtom);
  const sortOrder = useAtomValue(podSortOrderAtom);
  const collapsedIds = useAtomValue(mobileCollapsedAreaIdsAtom);
  const collapsedSet = new Set(collapsedIds);

  const areaViews = buildPodAreaViews({
    areas,
    threads: activeThreads,
    orchestratorsByGroupId,
    projects,
    sortOrder,
    otherLabel: gt`Other`,
  });

  if (areaViews.length === 0) {
    return (
      <View className="items-center px-6 py-10">
        <Text className="text-sm text-foreground-muted">{gt`No active Areas right now.`}</Text>
      </View>
    );
  }

  return (
    <View className="gap-2.5 px-3 pt-1 pb-4">
      {areaViews.map((area) => {
        const collapsed = collapsedSet.has(area.id);
        return (
          <View
            key={area.id}
            className={`rounded-2xl border border-border bg-surface ${
              area.allWorking ? "opacity-65" : ""
            }`}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: !collapsed }}
              onPress={() => toggleMobileCollapsedAreaId(area.id)}
              className="flex-row items-center justify-between gap-2 px-3 py-2.5"
            >
              <View className="min-w-0 flex-1 flex-row items-center gap-2">
                <Text className="text-xs text-foreground-muted">{collapsed ? "▸" : "▾"}</Text>
                <Text
                  className="min-w-0 flex-1 text-sm font-t3-semibold text-foreground"
                  numberOfLines={1}
                >
                  {area.name}
                </Text>
              </View>
              <View className="flex-row items-center gap-2">
                <Text className="text-xs text-foreground-muted">{area.totalThreadCount}</Text>
                {area.attentionCount > 0 ? (
                  <PodNotificationCountBadge count={area.attentionCount} />
                ) : null}
              </View>
            </Pressable>

            {!collapsed ? (
              <View className="gap-1 border-t border-border/60 px-2.5 py-2">
                {area.pods.map((pod) => (
                  <Pressable
                    key={pod.group.id}
                    accessibilityRole="button"
                    onPress={() => onOpenPod(pod.group.id)}
                    className={`flex-row items-center justify-between gap-2 rounded-xl bg-screen px-2.5 py-2 ${
                      pod.allWorking ? "opacity-65" : ""
                    }`}
                  >
                    <Text
                      className="min-w-0 flex-1 text-xs font-t3-medium text-foreground"
                      numberOfLines={1}
                    >
                      {pod.group.name}
                    </Text>
                    <View className="flex-row items-center gap-1.5">
                      <Text className="text-xs text-foreground-muted">{pod.members.length}</Text>
                      {pod.attentionCount > 0 ? (
                        <PodNotificationCountBadge count={pod.attentionCount} />
                      ) : null}
                      <Text className="text-xs text-foreground-muted">›</Text>
                    </View>
                  </Pressable>
                ))}

                {area.strayThreads.map((thread) => {
                  const needsYou = isPodThreadAttention(thread);
                  const working = isPodThreadWorking(thread);
                  return (
                    <Pressable
                      key={`${thread.environmentId}:${thread.id}`}
                      accessibilityRole="button"
                      onPress={() => onOpenThread(thread)}
                      className={`flex-row items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 ${
                        working && !needsYou ? "opacity-65" : ""
                      }`}
                    >
                      <View className="min-w-0 flex-1 flex-row items-center gap-2">
                        <View
                          className={`size-2 rounded-full ${
                            needsYou
                              ? "bg-destructive"
                              : working
                                ? "bg-accent"
                                : "bg-foreground-muted/40"
                          }`}
                        />
                        <Text
                          className="min-w-0 flex-1 text-xs text-foreground-muted"
                          numberOfLines={1}
                        >
                          {thread.title}
                        </Text>
                      </View>
                      {needsYou ? <PodNotificationCountBadge count={1} /> : null}
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
          </View>
        );
      })}

      <Pressable
        accessibilityRole="button"
        onPress={() => appAtomRegistry.set(mobileChatsViewAtom, "pods")}
        className="px-2 py-1"
      >
        <Text className="text-xs text-foreground-muted">
          {gt`Switch to Pods for snoozed and settled threads`}
        </Text>
      </Pressable>
    </View>
  );
}
