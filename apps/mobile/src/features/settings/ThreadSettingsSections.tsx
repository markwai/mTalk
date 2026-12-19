import { backgroundCompactionDescription } from "@t3tools/client-runtime/contract-labels";
import { T, useGT, msg, useMessages } from "gt-react-native";
import { Button } from "../../components/ui/Button";
import { SymbolView } from "../../components/ui/AppSymbol";
import {
  type AgentFeedbackMode,
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { useEnvironmentsWithScope } from "../../state/session";
import { AutoSettleDaysField } from "./components/AutoSettleDaysField";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import type { ComponentProps } from "react";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { supportsSharedSettingsSync } from "@t3tools/client-runtime/state/shared-settings";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { planAutoSettleSettingsSync, type AutoSettleSettings } from "./autoSettleSettingsSync";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { FleetSettingBadge } from "../../velo/settings/FleetSettingBadge";
import { getMobileFleetSettingsSnapshot } from "../../velo/settings/fleetSettingsStore";
import {
  managedSettingReason,
  resolveMobileSettingsTargets,
  uniformMobileSetting,
} from "./settings-scoped-server";

export function SettingsLabsRouteScreen() {
  const m = useMessages();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const boringSidebarEnabled =
    AsyncResult.isSuccess(preferences) && preferences.value.boringSidebarEnabled === true;

  // Preference load errors resolve to empty preferences, so this only waits out the first read.
  if (!AsyncResult.isSuccess(preferences))
    return <SettingsScreen title={gt`Labs`}>{null}</SettingsScreen>;
  if (preferences.value.labsWarningAccepted !== true) {
    return (
      <SettingsScreen title={gt`Labs`}>
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          className="flex-1"
          contentContainerClassName="gap-9 px-8 pt-8 pb-6"
        >
          <View className="items-center gap-5">
            <SymbolView name="flask" size={44} tintColorClassName="accent-warning-foreground" />
            <Text className="text-center text-2xl font-t3-bold text-foreground">
              {gt`Labs features are not stable`}
            </Text>
          </View>
          <View className="gap-6">
            <LabsWarningPoint
              icon="hammer"
              title={gt`Still being built`}
              body={gt`Features here can change or go away in any update.`}
            />
            <LabsWarningPoint
              icon="exclamationmark.triangle"
              title={gt`Things can break`}
              body={gt`Some act on your threads and machines, so expect rough edges.`}
            />
            <LabsWarningPoint
              icon="slider.horizontal.3"
              title={gt`You stay in control`}
              body={gt`Turn on only what you want to try. You can turn any of them off here later.`}
            />
          </View>
        </ScrollView>
        <View className="px-6 pt-3" style={{ paddingBottom: Math.max(insets.bottom, 18) + 6 }}>
          <Button
            tone="primary"
            fullWidth
            label={gt`I understand`}
            onPress={() => {
              void savePreferences({ labsWarningAccepted: true });
            }}
          />
        </View>
      </SettingsScreen>
    );
  }

  return (
    <SettingsScreen title={gt`Labs`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection title={gt`Sidebar`}>
          <SettingsSwitchRow
            icon="folder"
            label={gt`Boring sidebar (group by project)`}
            subtitle={gt`Group sidebar threads into project folders. Pinned threads stay on top, and Snoozed and Settled stay below the folders.`}
            value={boringSidebarEnabled}
            onValueChange={(value) => {
              void savePreferences({ boringSidebarEnabled: value });
            }}
          />
        </SettingsSection>
        <MachineBetaSection
          title={gt`Fast worktree checkout`}
          icon="bolt.circle"
          capability="fastWorktreeCheckout"
          setting="fastWorktreeCheckout"
          description={gt`On a Mac, clone new worktrees from a checkout cached in the Velo home folder instead of writing every file. Uses Git’s normal checkout when it can’t. Turning it off deletes the cache.`}
        />
        <MachineBetaSection
          title={gt`Background compaction`}
          icon="arrow.down.right.and.arrow.up.left"
          setting="backgroundCompactionEnabled"
          description={m(backgroundCompactionDescription)}
        />
        <AgentFeedbackSection />
      </ScrollView>
    </SettingsScreen>
  );
}

function LabsWarningPoint(props: {
  readonly icon: ComponentProps<typeof SymbolView>["name"];
  readonly title: string;
  readonly body: string;
}) {
  return (
    <View className="flex-row gap-4">
      <SymbolView name={props.icon} size={26} tintColorClassName="accent-primary-text" />
      <View className="flex-1 gap-0.5">
        <Text className="text-base font-t3-medium text-foreground">{props.title}</Text>
        <Text className="text-base text-foreground-muted">{props.body}</Text>
      </View>
    </View>
  );
}

const AUTO_SETTLE_DEFAULT_DAYS = DEFAULT_SERVER_SETTINGS.sidebarAutoSettleAfterDays ?? 7;

/**
 * Usage-limit and auto-settle rows. The Threads page owns their writes, so they share its queue
 * with the page's other project overrides, and their project override reset.
 */
export function AutoSettleSettingsRows(props: {
  readonly write: (patch: ServerSettingsPatch) => void;
  readonly pending: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const writableEnvironments = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const projectSelected = selectedProjectKey !== null;

  const projectMembers = projectSelected
    ? (selectedProject?.members.map((member) => member.project) ?? [])
    : null;
  const displayTargets = resolveMobileSettingsTargets(
    selectedTargets.filter(supportsSharedSettingsSync),
    projectMembers,
  );
  // The page saves to all its targets, so any read-only one blocks the save.
  const canWriteSettings =
    displayTargets.length > 0 &&
    resolveMobileSettingsTargets(selectedTargets, projectMembers).every((target) =>
      writableEnvironments.has(target.environment.environmentId),
    );
  const reference = displayTargets[0] ?? null;
  const referenceSettings = reference?.settings ?? null;
  const [retryStart, setRetryStart] = useState(
    referenceSettings?.overloadRetryWindow.start ?? "22:00",
  );
  const [retryEnd, setRetryEnd] = useState(referenceSettings?.overloadRetryWindow.end ?? "07:00");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Local text drafts mirror the selected server after a target change.
  useEffect(() => {
    if (referenceSettings === null) return;
    // oxlint-disable-next-line react/set-state-in-effect -- Local text drafts mirror the selected server after a target change.
    setRetryStart(referenceSettings.overloadRetryWindow.start);
    setRetryEnd(referenceSettings.overloadRetryWindow.end);
  }, [referenceSettings]);

  if (reference === null || referenceSettings === null) {
    return null;
  }

  const writeToAll = (
    patch: Partial<AutoSettleSettings> & {
      autoResumeLimitedThreads?: boolean;
      snoozeLimitedThreads?: boolean;
      autoFallbackOverloadedThreads?: boolean;
      autoRetryOverloadedThreads?: boolean;
      overloadRetryWindow?: { start: string; end: string };
    },
  ) => props.write(patch);

  const { patch: autoSettlePatch, mismatches } = planAutoSettleSettingsSync(
    {
      environmentId: reference.environment.environmentId,
      projectId: reference.projectId,
      settings: referenceSettings,
    },
    displayTargets.map((target) => ({
      environmentId: target.environment.environmentId,
      projectId: target.projectId,
      label: target.environment.label,
      settings: target.settings,
    })),
  );

  const disabled = !canWriteSettings || props.pending;
  const disabledFor = (...keys: string[]) =>
    disabled || managedSettingReason(displayTargets, keys, m) !== undefined;
  const afterDays = referenceSettings.sidebarAutoSettleAfterDays;
  const singleFleetTarget =
    !projectSelected && selectedTargets.length === 1 ? (selectedTargets[0] ?? null) : null;
  const singleFleetSnapshot = getMobileFleetSettingsSnapshot(singleFleetTarget);
  const hasFleetConnectedTarget =
    !projectSelected &&
    selectedTargets.some(
      (target) => getMobileFleetSettingsSnapshot(target)?.fleetConnected === true,
    );
  const fleetBadge = (settingKeys: readonly string[]) => (
    <FleetSettingBadge
      environmentId={singleFleetTarget?.environmentId ?? null}
      snapshot={singleFleetSnapshot}
      multiTargets={selectedTargets}
      settingKeys={settingKeys}
      serverScoped={!projectSelected}
      canWrite={canWriteSettings}
    />
  );

  return (
    <View className="gap-6">
      {!projectSelected ? (
        <SettingsSection title={gt`Usage limits`}>
          <SettingsSwitchRow
            icon="clock"
            label={gt`Resume after usage limits`}
            subtitle={gt`Automatically resume threads when their usage limits reset. You can cancel auto-resume in each thread.`}
            value={uniformMobileSetting(displayTargets, "autoResumeLimitedThreads")}
            disabled={disabledFor("autoResumeLimitedThreads")}
            onValueChange={(value) => writeToAll({ autoResumeLimitedThreads: value })}
          />
          {hasFleetConnectedTarget ? (
            <View className="flex-row justify-end px-4 pb-2">
              {fleetBadge(["autoResumeLimitedThreads"])}
            </View>
          ) : null}
          <SettingsSwitchRow
            icon="clock"
            label={gt`Snooze until limits reset`}
            subtitle={gt`Snooze threads until their usage limits reset. Enable auto-resume to continue the agent after the reset.`}
            value={uniformMobileSetting(displayTargets, "snoozeLimitedThreads")}
            disabled={disabledFor("snoozeLimitedThreads")}
            onValueChange={(value) => writeToAll({ snoozeLimitedThreads: value })}
          />
          {hasFleetConnectedTarget ? (
            <View className="flex-row justify-end px-4 pb-2">
              {fleetBadge(["snoozeLimitedThreads"])}
            </View>
          ) : null}
          <SettingsSwitchRow
            icon="arrow.triangle.2.circlepath"
            label={gt`Auto-switch model on overload or usage limits`}
            subtitle={gt`Automatically switch top-level threads to the next available model from another provider when a provider is overloaded or hits a usage limit.`}
            value={uniformMobileSetting(displayTargets, "autoFallbackOverloadedThreads")}
            disabled={disabledFor("autoFallbackOverloadedThreads")}
            onValueChange={(value) => writeToAll({ autoFallbackOverloadedThreads: value })}
          />
          {singleFleetSnapshot?.fleetConnected ? (
            <View className="flex-row justify-end px-4 pb-2">
              {fleetBadge(["autoFallbackOverloadedThreads"])}
            </View>
          ) : null}
          <SettingsSwitchRow
            icon="moon"
            label={gt`Retry provider overloads`}
            subtitle={gt`Automatically retry overloaded providers during the hours below. The server keeps working while Velo is closed.`}
            value={uniformMobileSetting(displayTargets, "autoRetryOverloadedThreads")}
            disabled={disabledFor("autoRetryOverloadedThreads")}
            onValueChange={(value) => writeToAll({ autoRetryOverloadedThreads: value })}
          />
          {uniformMobileSetting(displayTargets, "autoRetryOverloadedThreads") ? (
            <View className="flex-row items-center gap-3 px-4 pb-4">
              <View className="w-[22px] android:w-6" />
              <Text className="flex-1 text-sm text-foreground-muted">
                <T>Retry hours</T>
              </Text>
              <AppTextInput
                className="min-h-10 w-20 rounded-xl px-2 py-2 text-center text-sm"
                value={retryStart}
                editable={!disabledFor("overloadRetryWindow")}
                keyboardType="numbers-and-punctuation"
                maxLength={5}
                accessibilityLabel={gt`Retry window start`}
                onChangeText={(start) => {
                  setRetryStart(start);
                  if (/^([01]\d|2[0-3]):[0-5]\d$/.test(start)) {
                    writeToAll({
                      overloadRetryWindow: { ...referenceSettings.overloadRetryWindow, start },
                    });
                  }
                }}
              />
              <Text className="text-sm text-foreground-muted">–</Text>
              <AppTextInput
                className="min-h-10 w-20 rounded-xl px-2 py-2 text-center text-sm"
                value={retryEnd}
                editable={!disabledFor("overloadRetryWindow")}
                keyboardType="numbers-and-punctuation"
                maxLength={5}
                accessibilityLabel={gt`Retry window end`}
                onChangeText={(end) => {
                  setRetryEnd(end);
                  if (/^([01]\d|2[0-3]):[0-5]\d$/.test(end)) {
                    writeToAll({
                      overloadRetryWindow: { ...referenceSettings.overloadRetryWindow, end },
                    });
                  }
                }}
              />
            </View>
          ) : null}
        </SettingsSection>
      ) : null}
      <SettingsSection title={gt`Auto-settle`}>
        <SettingsSwitchRow
          icon="arrow.triangle.branch"
          label={gt`Auto-settle merged threads`}
          value={referenceSettings.sidebarAutoSettleOnMerge}
          disabled={disabledFor("sidebarAutoSettleOnMerge")}
          onValueChange={(value) => writeToAll({ sidebarAutoSettleOnMerge: value })}
        />
        {hasFleetConnectedTarget ? (
          <View className="flex-row justify-end px-4 pb-2">
            {fleetBadge(["sidebarAutoSettleOnMerge"])}
          </View>
        ) : null}
        <SettingsSwitchRow
          icon="clock"
          label={gt`Auto-settle inactive threads`}
          value={afterDays !== null}
          disabled={disabledFor("sidebarAutoSettleAfterDays")}
          onValueChange={(value) =>
            writeToAll({ sidebarAutoSettleAfterDays: value ? AUTO_SETTLE_DEFAULT_DAYS : null })
          }
        />
        {afterDays !== null ? (
          <View className="flex-row items-center gap-4 px-4 py-4 android:min-h-14 android:py-3">
            <View className="w-[22px] android:w-6" />
            <Text className="flex-1 text-foreground text-lg android:text-base">
              <T>Inactive days</T>
            </Text>
            <AutoSettleDaysField
              value={afterDays}
              disabled={disabledFor("sidebarAutoSettleAfterDays")}
              onValueChange={(value) => writeToAll({ sidebarAutoSettleAfterDays: value })}
            />
          </View>
        ) : null}
        {hasFleetConnectedTarget ? (
          <View className="flex-row justify-end px-4 pb-2">
            {fleetBadge(["sidebarAutoSettleAfterDays"])}
          </View>
        ) : null}
      </SettingsSection>
      {!props.pending && mismatches.length > 0 ? (
        <SettingsSection title={gt`Across environments`}>
          <View className="gap-3 p-4">
            <Text className="text-base text-foreground">
              <T>Auto-settle defaults differ</T>
            </Text>
            <Text className="text-sm text-foreground-muted">
              {mismatches.map((mismatch) => mismatch.label).join(", ")}
            </Text>
            <Button
              label={gt`Apply auto-settle defaults`}
              tone="secondary"
              disabled={disabledFor("sidebarAutoSettleOnMerge", "sidebarAutoSettleAfterDays")}
              onPress={() => writeToAll(autoSettlePatch)}
            />
          </View>
        </SettingsSection>
      ) : null}
    </View>
  );
}

type MachineBetaSetting = "fastWorktreeCheckout" | "backgroundCompactionEnabled";

const AGENT_FEEDBACK_CHOICES: ReadonlyArray<{
  readonly mode: AgentFeedbackMode;
  readonly label: string;
  readonly description: string;
}> = [
  { mode: "off", label: msg("Off"), description: msg("Agents send no feedback.") },
  {
    mode: "on-request",
    label: msg("When I ask"),
    description: msg(
      "When you ask, Velo shows you a scrubbed report for your approval. Nothing leaves this machine until you choose Send to the Velo maintainer. Conversation text is off unless you enable it.",
    ),
  },
  {
    mode: "auto",
    label: msg("Automatic"),
    description: msg(
      "Automatically sends short, scrubbed Velo problem reports to the Velo maintainer's beta inbox. They contain the category, subject, failure code, and provider/model, with no messages, conversation trace, or report prose. Reports you ask for still show an approval card.",
    ),
  },
];
const AGENT_FEEDBACK_LOCAL_DESCRIPTIONS: Record<AgentFeedbackMode, string> = {
  off: msg("Agents send no feedback."),
  "on-request": msg(
    "When you ask, Velo shows you a scrubbed report for your approval. Reports stay on this machine. Conversation text is off unless you enable it.",
  ),
  auto: msg(
    "Automatically saves short, scrubbed Velo problem reports on this machine. They contain the category, subject, failure code, and provider/model, with no messages, conversation trace, or report prose. Reports you ask for still show an approval card.",
  ),
};

/** One choice list per connected machine that offers it, since each machine's own setting decides. */
function AgentFeedbackSection() {
  const gt = useGT();
  const m = useMessages();
  const { environments } = useEnvironments();
  const supported = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities.agentFeedback === true,
  );
  const writable = useEnvironmentsWithScope(supported, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "agentFeedback beta update",
    reportFailure: true,
  });
  if (supported.length === 0) return null;
  return (
    <View className="gap-3">
      {supported.map((environment) => {
        const policy = environment.serverConfig?.managedPolicy;
        const managed = isManagedSettingPath(policy, "agentFeedback");
        const mode = environment.serverConfig?.settings.agentFeedback.mode;
        const deliveryConfigured =
          environment.serverConfig?.environment.capabilities.feedbackDeliveryConfigured === true;
        return (
          <View key={environment.environmentId} className="gap-2">
            <SettingsSection
              title={
                supported.length === 1
                  ? gt`Beta: Agent feedback`
                  : gt`Beta: Agent feedback · ${{ label: environment.label }}`
              }
              {...(managed
                ? { footer: gt`Managed by ${{ organization: policy?.organization }}.` }
                : {})}
            >
              {AGENT_FEEDBACK_CHOICES.map((choice, index) => (
                <SettingsChoiceRow
                  key={choice.mode}
                  label={m(choice.label)}
                  description={m(
                    deliveryConfigured
                      ? choice.description
                      : AGENT_FEEDBACK_LOCAL_DESCRIPTIONS[choice.mode],
                  )}
                  selected={mode === choice.mode}
                  separated={index > 0}
                  disabled={managed || !writable.has(environment.environmentId)}
                  onPress={() =>
                    void updateSettings({
                      environmentId: environment.environmentId,
                      input: { patch: { agentFeedback: { mode: choice.mode } } },
                    })
                  }
                />
              ))}
            </SettingsSection>
            <Text className="px-2 text-sm text-foreground-muted">
              {deliveryConfigured ? (
                <T>
                  A report you ask for is shown to you first in a card. Choose Send to the Velo
                  maintainer to deliver it. Turn on Include the conversation there to add the
                  messages of the turns the report is about.
                </T>
              ) : (
                <T>
                  A report you ask for is saved on this machine. Turn on Include the conversation in
                  the card to add the messages of the turns the report is about.
                </T>
              )}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

/** One switch per connected machine that offers the beta, since each machine's own setting decides. */
function MachineBetaSection({
  title,
  icon,
  capability,
  setting,
  description,
}: {
  readonly title: string;
  readonly icon: ComponentProps<typeof SettingsSwitchRow>["icon"];
  readonly capability?: "fastWorktreeCheckout";
  readonly setting: MachineBetaSetting;
  readonly description: string;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const supported = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig != null &&
      (capability === undefined ||
        environment.serverConfig.environment.capabilities[capability] === true),
  );
  const writable = useEnvironmentsWithScope(supported, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `${setting} beta update`,
    reportFailure: true,
  });
  if (supported.length === 0) return null;
  return (
    <View className="gap-3">
      <SettingsSection title={gt`Beta: ${{ feature: title }}`}>
        {supported.map((environment) => {
          const policy = environment.serverConfig?.managedPolicy;
          const managed = isManagedSettingPath(policy, setting);
          const fleetSnapshot = getMobileFleetSettingsSnapshot(
            environment.serverConfig ? { serverConfig: environment.serverConfig } : null,
          );
          const canWrite = writable.has(environment.environmentId);
          return (
            <View key={environment.environmentId}>
              <SettingsSwitchRow
                icon={icon}
                label={environment.label}
                {...(managed
                  ? {
                      subtitle: gt`Managed by ${{ organization: policy?.organization }}.`,
                    }
                  : {})}
                value={environment.serverConfig?.settings[setting] === true}
                disabled={managed || !canWrite}
                onValueChange={(value) =>
                  void updateSettings({
                    environmentId: environment.environmentId,
                    input: {
                      patch: { [setting]: value },
                    },
                  })
                }
              />
              {fleetSnapshot?.fleetConnected ? (
                <View className="flex-row justify-end px-4 pb-2">
                  <FleetSettingBadge
                    environmentId={environment.environmentId}
                    snapshot={fleetSnapshot}
                    settingKeys={[setting]}
                    serverScoped
                    canWrite={canWrite}
                  />
                </View>
              ) : null}
            </View>
          );
        })}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">{description}</Text>
    </View>
  );
}
