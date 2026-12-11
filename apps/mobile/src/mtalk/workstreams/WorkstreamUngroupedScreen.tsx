import { reviewStatus, threadKey } from "@t3tools/client-runtime/mtalk/workstreams";
import type { WorkstreamThread } from "@t3tools/contracts";
import { StackActions, useNavigation } from "@react-navigation/native";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent } from "react";
import { Pressable, View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useWorkspaceBackNavigation } from "../../features/layout/workspace/useAndroidWorkspaceNavigation";
import { relativeTime } from "../../lib/time";
import { reviewStatusLabel, reviewStatusStale, threadStateLabel } from "./reviewCopy";
import { useWorkstreams } from "./state";
import { WorkstreamToneDot } from "./WorkstreamToneDot";

export function WorkstreamUngroupedScreen() {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const goBack = useWorkspaceBackNavigation();
  const data = useWorkstreams();
  const onDisabledRedirect = useEffectEvent(() => {
    goBack();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- redirect away when Workstreams is turned off
  useEffect(() => {
    if (!data.enabled) onDisabledRedirect();
  }, [data.enabled]);

  const openThread = (t: WorkstreamThread) => {
    navigation.dispatch(
      StackActions.push("Thread", {
        environmentId: String(t.environmentId),
        threadId: String(t.threadId),
      }),
    );
  };

  const openOrganize = (t: WorkstreamThread) => {
    navigation.navigate("WorkstreamOrganize", {
      threads: [{ environmentId: String(t.environmentId), threadId: String(t.threadId) }],
    });
  };

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt`Ungrouped threads`}
        subtitle={
          data.ungrouped.length > 0
            ? gt`${plural(
                { count: data.ungrouped.length },
                {
                  one: part`${{ count: data.ungrouped.length }} thread`,
                  other: part`${{ count: data.ungrouped.length }} threads`,
                },
              )}`
            : undefined
        }
        onBackToList={goBack}
      />

      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-2 px-4 pt-3 pb-8"
      >
        {data.ungrouped.length === 0 ? (
          <View className="py-16">
            <EmptyState
              title={gt`No ungrouped threads`}
              detail={gt`Every active thread is part of a workstream.`}
              variant="plain"
            />
          </View>
        ) : (
          data.ungrouped.map((t) => {
            const machineLabel =
              data.environments.presentationById.get(t.environmentId)?.entry.target.label ??
              t.environmentId;
            const firstPr = t.pullRequests.find((p) => p.snapshot?.state === "open");
            const prParts = firstPr ? reviewStatus(firstPr) : null;
            const stale = prParts != null && reviewStatusStale(prParts, data.now);
            return (
              <View
                key={threadKey(t)}
                className="flex-row items-center gap-2 rounded-2xl border border-border bg-card p-3.5"
              >
                <Pressable
                  accessibilityRole="button"
                  onPress={() => openThread(t)}
                  className="min-w-0 flex-1 flex-row items-start gap-2.5 active:opacity-70"
                >
                  <View className="mt-1.5">
                    <WorkstreamToneDot
                      size={9}
                      tone={
                        t.settledAt
                          ? "done"
                          : t.failed || t.interrupted
                            ? "blocked"
                            : t.waiting || t.reply
                              ? "you"
                              : t.working
                                ? "moving"
                                : "idle"
                      }
                    />
                  </View>
                  <View className="min-w-0 flex-1 gap-0.5">
                    <Text
                      textRole="body"
                      numberOfLines={2}
                      className="font-t3-medium text-foreground"
                    >
                      {t.title}
                    </Text>
                    <Text textRole="caption" className="text-foreground-muted">
                      {`${machineLabel} · ${threadStateLabel(t, gt)} · ${relativeTime(t.updatedAt, data.now, messages)}`}
                    </Text>
                    {prParts ? (
                      <Text
                        textRole="caption"
                        numberOfLines={2}
                        className={stale ? "text-warning-foreground" : "text-foreground-muted"}
                      >
                        {reviewStatusLabel(prParts, gt, messages, data.now)}
                      </Text>
                    ) : null}
                  </View>
                </Pressable>
                {t.automaticEligible && !t.scheduled ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Move to workstream`}
                    hitSlop={4}
                    onPress={() => openOrganize(t)}
                    className="min-h-[36px] flex-row items-center gap-1 rounded-full bg-subtle px-3 py-1.5 active:opacity-70"
                  >
                    <SymbolView name="target" size={13} tintColorClassName="accent-icon" />
                    <Text textRole="caption" className="font-t3-medium text-foreground">
                      {gt`Move`}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })
        )}
      </ScreenScrollView>
    </View>
  );
}
