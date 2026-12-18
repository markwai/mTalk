import { DEFAULT_CLONE_ROOT } from "@t3tools/client-runtime/operations/projects";
import { useAtomValue } from "@effect/atom-react";
import { simulatorControls } from "@t3tools/client-runtime/state/device";
import { deviceEnvironment } from "../../state/device";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react-native";
import { useNavigation } from "@react-navigation/native";
import { SettingsRow } from "./components/SettingsRow";
import {
  AuthSettingsWriteScope,
  codexMcpToolApprovalKey,
  type EnvironmentId,
} from "@t3tools/contracts";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { mtalkFleetEnvironment } from "../../mtalk/fleetState";
import { useAtomCommand } from "../../state/use-atom-command";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type ResponseStreamingMode,
  type ServerSettings,
  type ServerSettingsPatch,
  type ThreadEnvMode,
  type WorktreeSubmodules,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectScopedServerSettingKey,
} from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  RUNTIME_MODE_CHOICES,
  withManagedRuntimeModeLimits,
} from "../threads/thread-settings-options";
import { SettingsScreen } from "./components/SettingsScreen";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { BranchNamingSettings } from "./components/BranchNamingSettings";
import { DatabaseStorageNotice } from "./components/DatabaseStorageNotice";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { SymbolView } from "../../components/ui/AppSymbol";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { IssueTrackerSection } from "./components/IssueTrackerSection";
import { SourceControlProvidersSection } from "./components/SourceControlProvidersSection";
import { SettingsProjectOverridesSection } from "./components/SettingsProjectOverridesSection";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { useSettingsWriter } from "./useSettingsWriter";
import {
  managedSettingReason,
  planMobileScopedSettingsClear,
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
  uniformMobileSetting,
  type ScopedMobileSettingsTarget,
} from "./settings-scoped-server";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { AutoSettleSettingsRows } from "./ThreadSettingsSections";
import {
  T3_TOOLS_TITLE,
  alwaysAllowedCount,
  projectToolApprovals,
  revokeToolApprovalWrites,
  supportsSharedSettingsSync,
} from "@t3tools/client-runtime/state/shared-settings";
import { FleetSettingBadge } from "../../mtalk/settings/FleetSettingBadge";
import { MobileFleetSettingsBanner } from "../../mtalk/settings/MobileFleetSettingsBanner";
import {
  filterMobileScopedFleetWrites,
  getMobileFleetSettingsSnapshot,
} from "../../mtalk/settings/fleetSettingsStore";

type SettingsPage = "threads" | "source-control" | "worktrees" | "maintenance";

const PAGE_TITLES: Record<SettingsPage, string | Msg> = {
  threads: msg({ context: "settings page title" })`Threads`,
  "source-control": msg("Source control & issues"),
  worktrees: msg("Worktrees"),
  maintenance: msg("Maintenance"),
};

const PAGE_PROJECT_KEYS: Record<SettingsPage, readonly ProjectScopedServerSettingKey[]> = {
  threads: [
    "defaultThreadEnvMode",
    "defaultRuntimeMode",
    "responseStreamingMode",
    "enableAgentBrowserAccess",
    "sidebarAutoSettleOnMerge",
    "sidebarAutoSettleAfterDays",
  ],
  "source-control": ["defaultAutoPull", "removeAgentCreditsOnMerge"],
  worktrees: [
    "newWorktreesStartFromOrigin",
    "worktreeSubmodules",
    "branchNamingMode",
    "branchNamePrefix",
    "branchNameInstructions",
  ],
  maintenance: ["continueThreadsAfterServerUpdate"],
};

const SUBMODULE_CHOICES: ReadonlyArray<{
  readonly mode: WorktreeSubmodules | null;
  readonly label: string | Msg;
  readonly description: string;
}> = [
  {
    mode: null,
    label: msg({ context: "use the inherited value" })`Inherit`,
    description: msg("Use the repository's t3.json, or initialize recursively."),
  },
  {
    mode: "recursive",
    label: msg({ context: "initialize submodules recursively" })`Recursive`,
    description: msg("Initialize nested submodules too."),
  },
  {
    mode: "top-level",
    label: msg("Top level only"),
    description: msg("Skip submodules declared inside other submodules."),
  },
  {
    mode: "none",
    label: msg({ context: "do not initialize submodules" })`Skip`,
    description: msg("Leave submodules empty for a setup script."),
  },
];

const WORKSPACE_CHOICES: ReadonlyArray<{
  readonly mode: ThreadEnvMode | null;
  readonly label: string | Msg;
  readonly description: string;
}> = [
  {
    mode: null,
    label: msg({ context: "use the inherited value" })`Inherit`,
    description: msg("Use the repository's t3.json, or the current checkout."),
  },
  {
    mode: "local",
    label: msg("Current checkout"),
    description: msg("Start new threads in the existing workspace."),
  },
  {
    mode: "worktree",
    label: msg("New worktree"),
    description: msg("Give each new thread a separate checkout."),
  },
];

const STREAMING_CHOICES: ReadonlyArray<{
  readonly mode: ResponseStreamingMode;
  readonly label: string;
  readonly description: string;
}> = [
  {
    mode: "turn",
    label: msg("After the turn"),
    description: msg("Show the answer when the agent finishes."),
  },
  {
    mode: "paragraph",
    label: msg("Finished paragraphs"),
    description: msg("Show each paragraph or code block as it completes."),
  },
];

// Only servers with thread auto-settlement store these, so other targets get the rest of a patch.
const AUTO_SETTLE_SETTING_KEYS: ReadonlySet<string> = new Set([
  "sidebarAutoSettleOnMerge",
  "sidebarAutoSettleAfterDays",
  "autoResumeLimitedThreads",
  "snoozeLimitedThreads",
  "autoFallbackOverloadedThreads",
  "autoRetryOverloadedThreads",
  "overloadRetryWindow",
]);

function planServerSettingsWrites(
  targets: readonly ScopedMobileSettingsTarget[],
  projectSelected: boolean,
  patch: ServerSettingsPatch,
) {
  const capable = targets.filter((target) => supportsSharedSettingsSync(target.environment));
  const others = targets.filter((target) => !supportsSharedSettingsSync(target.environment));
  const othersPatch = Object.fromEntries(
    Object.entries(patch).filter(([key]) => !AUTO_SETTLE_SETTING_KEYS.has(key)),
  ) as ServerSettingsPatch;
  return [
    ...planMobileScopedSettingsPatch(capable, projectSelected, patch),
    ...(Object.keys(othersPatch).length > 0
      ? planMobileScopedSettingsPatch(others, projectSelected, othersPatch)
      : []),
  ];
}

function normalizeInheritedCloneRoot(rawBaseDirectory: string, serverDefault: string): string {
  const raw = rawBaseDirectory.trim();
  if (raw.length === 0) return serverDefault;
  if (
    raw.startsWith("~") ||
    raw.startsWith("/") ||
    raw.startsWith(".") ||
    /^[A-Za-z]:[\\/]/.test(raw)
  ) {
    return raw;
  }
  return `~/${raw}`;
}

export function SettingsThreadsRouteScreen() {
  return <ServerSettingsDetail page="threads" />;
}

export function SettingsEnvironmentSourceControlRouteScreen() {
  return <ServerSettingsDetail page="source-control" />;
}

export function SettingsWorktreesRouteScreen() {
  return <ServerSettingsDetail page="worktrees" />;
}

export function SettingsEnvironmentMaintenanceRouteScreen() {
  return <ServerSettingsDetail page="maintenance" />;
}

function ServerSettingsDetail(props: { readonly page: SettingsPage }) {
  const gt = useGT();
  const m = useMessages();
  const environmentMenu = useSettingsEnvironmentMenu();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const writableEnvironments = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const projectSelected = selectedProjectKey !== null;
  const targets = resolveMobileSettingsTargets(
    selectedTargets,
    projectSelected ? (selectedProject?.members.map((member) => member.project) ?? []) : null,
  );
  const [pendingWrites, setPendingWrites] = useState(0);
  const writeInFlight = useRef(false);
  // Closing views can save after controls disable; queue those patches behind the pending write.
  const queuedPatch = useRef<{ key: string; patch: ServerSettingsPatch } | null>(null);
  const targetsKey = targets
    .map((target) => `${target.environment.environmentId}:${target.projectId}`)
    .join(",");
  const [pendingTargets, setPendingTargets] = useState<
    readonly ScopedMobileSettingsTarget[] | null
  >(null);
  const canWriteSettings =
    targets.length > 0 &&
    targets.every((target) => writableEnvironments.has(target.environment.environmentId));
  const displayTargets = pendingWrites > 0 && pendingTargets !== null ? pendingTargets : targets;
  const hasConnectedSelection = targets.length > 0;
  const reference = displayTargets[0] ?? null;
  const uniform = <K extends keyof ServerSettings>(key: K) =>
    uniformMobileSetting(displayTargets, key);
  // `uniform` folds a real null into "mixed"; nullable keys need the distinction.
  const isMixed = (key: keyof ServerSettings) =>
    reference === null ||
    displayTargets.some((entry) => entry.settings[key] !== reference.settings[key]);
  const writeSettings = useSettingsWriter();
  const [approvalsOpen, setApprovalsOpen] = useState(false);
  const rememberedApprovals =
    props.page === "threads" ? projectToolApprovals(targets, projectGroups) : [];
  const write = (patch: ServerSettingsPatch) => {
    if (writeInFlight.current) {
      const queued = queuedPatch.current;
      queuedPatch.current = {
        key: targetsKey,
        patch: queued?.key === targetsKey ? { ...queued.patch, ...patch } : patch,
      };
      return;
    }
    if (
      !hasConnectedSelection ||
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      )
    )
      return;
    const plannedWrites = planServerSettingsWrites(targets, projectSelected, patch);
    const writes =
      !projectSelected && plannedWrites.length > 1
        ? filterMobileScopedFleetWrites(selectedTargets, plannedWrites)
        : plannedWrites;
    if (writes.length === 0) return;
    writeInFlight.current = true;
    setPendingTargets(targets);
    setPendingWrites((count) => count + 1);
    void writeSettings(targets, writes).finally(() => {
      writeInFlight.current = false;
      setPendingTargets(null);
      setPendingWrites((count) => count - 1);
      const queued = queuedPatch.current;
      queuedPatch.current = null;
      // These targets may not show this write yet, so send it again with the
      // queued patch; project overrides are replaced whole.
      if (queued?.key === targetsKey) write({ ...patch, ...queued.patch });
    });
  };
  const clearProjectOverrides = () => {
    if (
      writeInFlight.current ||
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      )
    )
      return;
    const writes = planMobileScopedSettingsClear(targets, PAGE_PROJECT_KEYS[props.page]);
    if (writes.length === 0) return;
    writeInFlight.current = true;
    setPendingTargets(targets);
    setPendingWrites((count) => count + 1);
    void writeSettings(targets, writes).finally(() => {
      writeInFlight.current = false;
      // Resending a draft over these pre-clear targets would undo the clear.
      queuedPatch.current = null;
      setPendingTargets(null);
      setPendingWrites((count) => count - 1);
    });
  };
  const disabled = !canWriteSettings || pendingWrites > 0 || !hasConnectedSelection;
  const managed = (...keys: string[]) => managedSettingReason(targets, keys, m);
  // A locked row keeps its explanation and says who manages it.
  const managedSubtitle = (key: string, subtitle: string) => {
    const reason = managed(key);
    return reason === undefined ? subtitle : gt`${{ subtitle }} ${{ reason }}`;
  };
  const runtimeModeChoices = withManagedRuntimeModeLimits(
    RUNTIME_MODE_CHOICES,
    targets.map((target) => target.environment.serverConfig.managedPolicy),
    m,
  );
  const disabledFor = (key: string) =>
    disabled ||
    managed(key) !== undefined ||
    (projectSelected &&
      !PROJECT_SCOPED_SERVER_SETTING_KEYS.includes(
        key as (typeof PROJECT_SCOPED_SERVER_SETTING_KEYS)[number],
      ));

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
    <SettingsScreen title={m(PAGE_TITLES[props.page])} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!hasConnectedSelection || reference === null ? (
          <Text className="px-2 text-base text-foreground-muted">
            {projectSelected
              ? gt`Select a project with a checkout on a connected environment.`
              : gt`Use the filter above to select a connected environment.`}
          </Text>
        ) : (
          <MobileFleetSettingsBanner targets={selectedTargets} writableIds={writableEnvironments} />
        )}
        {!hasConnectedSelection || reference === null ? null : (
          <>
            <ManagedPolicyNotice targets={targets} />
            {projectSelected ? (
              <SettingsProjectOverridesSection
                projectLabel={selectedProject?.label ?? gt`Unavailable project`}
                hasOverrides={targets.some((target) =>
                  PAGE_PROJECT_KEYS[props.page].some((key) => target.sources[key] === "project"),
                )}
                pending={pendingWrites > 0}
                disabled={!canWriteSettings}
                onClear={clearProjectOverrides}
              />
            ) : null}
            {props.page === "threads" ? (
              <>
                <SettingsSection
                  title={gt`Default workspace`}
                  footer={managed("defaultThreadEnvMode")}
                  trailing={
                    pendingWrites === 0 && isMixed("defaultThreadEnvMode") ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : (
                      fleetBadge(["defaultThreadEnvMode"])
                    )
                  }
                >
                  {WORKSPACE_CHOICES.filter(
                    (choice) => choice.mode !== null || !projectSelected,
                  ).map((choice, index) => (
                    <SettingsChoiceRow
                      key={choice.mode ?? "inherit"}
                      label={m(choice.label)}
                      description={m(choice.description)}
                      selected={
                        !isMixed("defaultThreadEnvMode") &&
                        uniform("defaultThreadEnvMode") === choice.mode
                      }
                      separated={index > 0}
                      disabled={disabledFor("defaultThreadEnvMode")}
                      onPress={() => write({ defaultThreadEnvMode: choice.mode })}
                    />
                  ))}
                </SettingsSection>
                <SettingsSection
                  title={gt`Default permissions`}
                  footer={managed("defaultRuntimeMode")}
                  trailing={
                    pendingWrites === 0 && uniform("defaultRuntimeMode") === null ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : (
                      fleetBadge(["defaultRuntimeMode"])
                    )
                  }
                >
                  {runtimeModeChoices.map((choice, index) => (
                    <SettingsChoiceRow
                      key={choice.mode}
                      label={m(choice.label)}
                      description={choice.disabledReason ?? m(choice.description)}
                      selected={uniform("defaultRuntimeMode") === choice.mode}
                      separated={index > 0}
                      disabled={
                        disabledFor("defaultRuntimeMode") || choice.disabledReason !== undefined
                      }
                      onPress={() => write({ defaultRuntimeMode: choice.mode })}
                    />
                  ))}
                </SettingsSection>
                <SettingsSection
                  title={gt`Response streaming`}
                  footer={managed("responseStreamingMode")}
                  trailing={
                    pendingWrites === 0 && uniform("responseStreamingMode") === null ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : (
                      fleetBadge(["responseStreamingMode"])
                    )
                  }
                >
                  {STREAMING_CHOICES.map((choice, index) => (
                    <SettingsChoiceRow
                      key={choice.mode}
                      label={m(choice.label)}
                      description={m(choice.description)}
                      selected={uniform("responseStreamingMode") === choice.mode}
                      separated={index > 0}
                      disabled={disabledFor("responseStreamingMode")}
                      onPress={() => write({ responseStreamingMode: choice.mode })}
                    />
                  ))}
                </SettingsSection>
                <SettingsSection
                  title={gt`Preview browser`}
                  trailing={fleetBadge(["enableAgentBrowserAccess"])}
                >
                  <SettingsSwitchRow
                    icon="globe"
                    label={gt`Agent browser access`}
                    subtitle={managedSubtitle(
                      "enableAgentBrowserAccess",
                      gt`Allow agents to use the in-app preview browser.`,
                    )}
                    value={uniform("enableAgentBrowserAccess")}
                    disabled={disabledFor("enableAgentBrowserAccess")}
                    onValueChange={(value) => write({ enableAgentBrowserAccess: value })}
                  />
                </SettingsSection>
                <AutoSettleSettingsRows write={write} pending={pendingWrites > 0} />
                {rememberedApprovals.length > 0 ? (
                  <SettingsSection>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ expanded: approvalsOpen }}
                      accessibilityLabel={[
                        m(T3_TOOLS_TITLE),
                        m(alwaysAllowedCount(rememberedApprovals.length)),
                      ].join(", ")}
                      className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-60"
                      onPress={() => setApprovalsOpen(!approvalsOpen)}
                    >
                      <SymbolView
                        name="wrench.and.screwdriver"
                        size={22}
                        tintColorClassName="accent-icon"
                      />
                      <Text textRole="body" className="flex-1 text-foreground">
                        {m(T3_TOOLS_TITLE)}
                      </Text>
                      <Text
                        textRole="footnote"
                        className="max-w-[40%] text-right text-foreground-muted"
                      >
                        {m(alwaysAllowedCount(rememberedApprovals.length))}
                      </Text>
                      <SymbolView
                        name={approvalsOpen ? "chevron.down" : "chevron.right"}
                        size={16}
                        tintColorClassName="accent-chevron"
                      />
                    </Pressable>
                    {approvalsOpen ? (
                      <>
                        {rememberedApprovals.map((entry) => {
                          const { approval, environmentId, detail } = entry;
                          const disabled = !writableEnvironments.has(environmentId);
                          return (
                            <View
                              key={JSON.stringify([
                                environmentId,
                                codexMcpToolApprovalKey(approval),
                              ])}
                              className="min-h-16 flex-row items-center gap-2 border-t border-border-subtle ps-4 pe-1"
                            >
                              <View className="min-w-0 flex-1 gap-1 py-3">
                                <Text textRole="body" className="text-foreground">
                                  {approval.tool}
                                </Text>
                                <Text textRole="footnote" className="text-foreground-muted">
                                  {detail}
                                </Text>
                              </View>
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={`${gt`Revoke approval for ${{ tool: approval.tool }}`} · ${detail}`}
                                className="min-h-[48px] justify-center px-3 active:opacity-60 disabled:opacity-45"
                                disabled={disabled}
                                onPress={() =>
                                  void writeSettings(targets, revokeToolApprovalWrites([entry]))
                                }
                              >
                                <Text className="text-sm font-t3-medium text-primary-text">{gt`Revoke`}</Text>
                              </Pressable>
                            </View>
                          );
                        })}
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={gt`Reset all`}
                          className="min-h-[48px] items-center justify-center border-t border-border-subtle px-4 active:opacity-60 disabled:opacity-45"
                          disabled={
                            !rememberedApprovals.every(({ environmentId }) =>
                              writableEnvironments.has(environmentId),
                            )
                          }
                          onPress={() =>
                            void writeSettings(
                              targets,
                              revokeToolApprovalWrites(rememberedApprovals),
                            )
                          }
                        >
                          <Text
                            textRole="body"
                            className="text-danger-foreground"
                          >{gt`Reset all`}</Text>
                        </Pressable>
                      </>
                    ) : null}
                  </SettingsSection>
                ) : null}
              </>
            ) : null}

            {props.page === "source-control" ? (
              <>
                {projectSelected ? null : (
                  <SourceControlProvidersSection
                    environments={selectedTargets}
                    canWrite={(environmentId) => writableEnvironments.has(environmentId)}
                  />
                )}
                {projectSelected ? null : <IssueTrackerSection environments={selectedTargets} />}
                <SettingsSection
                  title={gt`Pull requests`}
                  trailing={fleetBadge(["removeAgentCreditsOnMerge"])}
                >
                  <SettingsSwitchRow
                    icon={PullRequestGlyph.merged}
                    label={gt`Remove agent credits when merging`}
                    subtitle={managedSubtitle(
                      "removeAgentCreditsOnMerge",
                      gt`Remove recognized agent credits from merge and squash messages on hosts that support it, keeping human co-authors. Includes auto-merge. Excludes merge queues, stack merges, and existing commits.`,
                    )}
                    value={uniform("removeAgentCreditsOnMerge")}
                    disabled={disabledFor("removeAgentCreditsOnMerge")}
                    onValueChange={(value) => write({ removeAgentCreditsOnMerge: value })}
                  />
                </SettingsSection>
                <SettingsSection
                  title={gt`Default branch`}
                  trailing={fleetBadge(["defaultAutoPull"])}
                >
                  <SettingsSwitchRow
                    icon="arrow.down.circle"
                    label={gt`Automatically pull`}
                    subtitle={managedSubtitle(
                      "defaultAutoPull",
                      gt`Keep the default branch current when there are no local changes.`,
                    )}
                    value={uniform("defaultAutoPull")}
                    disabled={disabledFor("defaultAutoPull")}
                    onValueChange={(value) => write({ defaultAutoPull: value })}
                  />
                </SettingsSection>
                <SettingsSection title={gt`Clones`} trailing={fleetBadge(["ghqCloneLayout"])}>
                  {!projectSelected && targets.length === 1 && reference !== null ? (
                    <FleetCloneFolderRow
                      key={reference.environment.environmentId}
                      environmentId={reference.environment.environmentId}
                      inheritedRoot={normalizeInheritedCloneRoot(
                        reference.settings.addProjectBaseDirectory,
                        reference.environment.serverConfig.defaultCloneRoot ?? DEFAULT_CLONE_ROOT,
                      )}
                      disabled={disabled}
                    />
                  ) : null}
                  <SettingsSwitchRow
                    icon="folder"
                    label={gt`Clone into host folders`}
                    subtitle={gt`Clones go to ${{ path: "github.com/owner/repo" }} under the clone folder, like ${{ tool: "ghq" }}.`}
                    value={uniform("ghqCloneLayout")}
                    disabled={disabledFor("ghqCloneLayout")}
                    onValueChange={(value) => write({ ghqCloneLayout: value })}
                  />
                </SettingsSection>
              </>
            ) : null}

            {props.page === "worktrees" ? (
              <>
                <SettingsSection
                  title={gt`New worktrees`}
                  trailing={fleetBadge(["newWorktreesStartFromOrigin"])}
                >
                  <SettingsSwitchRow
                    icon="arrow.triangle.branch"
                    label={gt`Start from remote`}
                    subtitle={managedSubtitle(
                      "newWorktreesStartFromOrigin",
                      gt`Uses the latest commit of the base branch’s tracked remote branch, even if its name differs. Otherwise uses the same-named branch on origin. Uses your local branch if that remote branch is missing.`,
                    )}
                    value={uniform("newWorktreesStartFromOrigin")}
                    disabled={disabledFor("newWorktreesStartFromOrigin")}
                    onValueChange={(value) => write({ newWorktreesStartFromOrigin: value })}
                  />
                </SettingsSection>
                <SettingsSection
                  title={gt`Worktree submodules`}
                  footer={managed("worktreeSubmodules")}
                  trailing={
                    pendingWrites === 0 && isMixed("worktreeSubmodules") ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : (
                      fleetBadge(["worktreeSubmodules"])
                    )
                  }
                >
                  {SUBMODULE_CHOICES.filter(
                    (choice) => choice.mode !== null || !projectSelected,
                  ).map((choice, index) => (
                    <SettingsChoiceRow
                      key={choice.mode ?? "inherit"}
                      label={m(choice.label)}
                      description={m(choice.description)}
                      selected={
                        !isMixed("worktreeSubmodules") &&
                        uniform("worktreeSubmodules") === choice.mode
                      }
                      separated={index > 0}
                      disabled={disabledFor("worktreeSubmodules")}
                      onPress={() => write({ worktreeSubmodules: choice.mode })}
                    />
                  ))}
                </SettingsSection>
                <BranchNamingSettings
                  key={targetsKey}
                  mode={uniform("branchNamingMode")}
                  prefix={uniform("branchNamePrefix")}
                  instructions={uniform("branchNameInstructions")}
                  trailing={fleetBadge([
                    "branchNamingMode",
                    "branchNamePrefix",
                    "branchNameInstructions",
                  ])}
                  disabled={{
                    mode: disabledFor("branchNamingMode"),
                    prefix: disabledFor("branchNamePrefix"),
                    instructions: disabledFor("branchNameInstructions"),
                  }}
                  onChange={write}
                />
              </>
            ) : null}

            {props.page === "maintenance" ? (
              <>
                {!projectSelected ? (
                  singleFleetTarget?.serverConfig.environment.capabilities.simulatorCleanup ? (
                    <SimulatorSettings
                      environmentId={singleFleetTarget.environmentId}
                      mac={singleFleetTarget.label}
                      settings={reference.settings}
                      write={write}
                      disabledFor={disabledFor}
                    />
                  ) : selectedTargets.some(
                      (target) => target.serverConfig.environment.capabilities.simulatorCleanup,
                    ) ? (
                    <Text className="px-2 text-base text-foreground-muted">{gt`Select one Mac to manage simulator cleanup.`}</Text>
                  ) : null
                ) : null}
                {!projectSelected ? (
                  <DatabaseStorageNotice
                    targets={selectedTargets.filter(
                      (target) =>
                        target.serverConfig.environment.capabilities.databaseStorage === true,
                    )}
                  />
                ) : null}
                {!projectSelected ? (
                  <SettingsSection title={gt`Manage environments`}>
                    {selectedTargets.map((target) => (
                      <SettingsRow
                        key={target.environmentId}
                        icon="server.rack"
                        label={target.label}
                        value={gt`Server and provider updates`}
                        onPress={() =>
                          navigation.navigate("SettingsEnvironmentDetail", {
                            environmentId: target.environmentId,
                          })
                        }
                      />
                    ))}
                  </SettingsSection>
                ) : null}
                <SettingsSection title={gt`Updates`}>
                  <SettingsSwitchRow
                    icon="arrow.clockwise"
                    label={gt`Check provider updates`}
                    subtitle={managedSubtitle(
                      "enableProviderUpdateChecks",
                      projectSelected
                        ? gt`Environment-wide setting. Select All projects to change it.`
                        : gt`Check installed provider CLIs for newer versions and fetch model catalog updates. When off, new models may not appear.`,
                    )}
                    value={uniform("enableProviderUpdateChecks")}
                    disabled={disabledFor("enableProviderUpdateChecks")}
                    onValueChange={(value) => write({ enableProviderUpdateChecks: value })}
                  />
                  {hasFleetConnectedTarget ? (
                    <View className="flex-row justify-end px-4 pb-2">
                      {fleetBadge(["enableProviderUpdateChecks"])}
                    </View>
                  ) : null}
                  <View className="border-t border-border-subtle">
                    <SettingsSwitchRow
                      icon="arrow.uturn.forward"
                      label={gt`Continue after restart`}
                      subtitle={managedSubtitle(
                        "continueThreadsAfterServerUpdate",
                        gt`Resume interrupted threads after an update or restart.`,
                      )}
                      value={uniform("continueThreadsAfterServerUpdate")}
                      disabled={disabledFor("continueThreadsAfterServerUpdate")}
                      onValueChange={(value) => write({ continueThreadsAfterServerUpdate: value })}
                    />
                    {hasFleetConnectedTarget ? (
                      <View className="flex-row justify-end px-4 pb-2">
                        {fleetBadge(["continueThreadsAfterServerUpdate"])}
                      </View>
                    ) : null}
                  </View>
                  <View className="border-t border-border-subtle">
                    <SettingsSwitchRow
                      icon="bolt.circle"
                      label={gt`Keep awake while agents work`}
                      subtitle={managedSubtitle(
                        "keepAwakeWhileAgentsWork",
                        projectSelected
                          ? gt`Environment-wide setting. Select All projects to change it.`
                          : gt`Stop the computer from sleeping while agents work. Closing a laptop lid still sleeps it.`,
                      )}
                      value={uniform("keepAwakeWhileAgentsWork")}
                      disabled={disabledFor("keepAwakeWhileAgentsWork")}
                      onValueChange={(value) => write({ keepAwakeWhileAgentsWork: value })}
                    />
                    {hasFleetConnectedTarget ? (
                      <View className="flex-row justify-end px-4 pb-2">
                        {fleetBadge(["keepAwakeWhileAgentsWork"])}
                      </View>
                    ) : null}
                  </View>
                </SettingsSection>
              </>
            ) : null}
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function SimulatorSettings({
  environmentId,
  mac,
  settings,
  write,
  disabledFor,
}: {
  environmentId: EnvironmentId;
  mac: string;
  settings: ServerSettings;
  write: (patch: ServerSettingsPatch) => void;
  disabledFor: (key: string) => boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const state = useEnvironmentQuery(deviceEnvironment.state({ environmentId, input: {} }));
  const control = useAtomCommand(deviceEnvironment.simulatorCleanup, { reportFailure: false });
  const applyControl = async (input: Parameters<typeof control>[0]["input"], title: string) => {
    const result = await control({ environmentId, input });
    if (result._tag === "Failure")
      Dialog.alert(title, formatEnvironmentQueryError(result.cause, m));
  };
  const operate = useAtomValue(deviceEnvironment.simulatorCleanup.permissionAtom(environmentId));
  const minutes = settings.simulatorIdleMinutes;
  const ui = simulatorControls(mac, state.data, m, minutes);
  const disabled = !operate || disabledFor("simulatorIdleMinutes");
  return (
    <SettingsSection title={mac}>
      <SettingsSwitchRow
        icon="timer"
        label={gt`Auto-stop idle simulators`}
        subtitle={ui.description}
        value={minutes !== null}
        disabled={disabled}
        onValueChange={(enabled) => write({ simulatorIdleMinutes: enabled ? 30 : null })}
      />
      {minutes !== null ? (
        <>
          <Text textRole="footnote" className="px-4 pb-2 pt-3 text-foreground-muted">
            {ui.timeout}
          </Text>
          {ui.intervals.map((item) => (
            <SettingsChoiceRow
              key={item.minutes}
              separated
              label={item.label}
              selected={minutes === item.minutes}
              disabled={disabled}
              onPress={() => write({ simulatorIdleMinutes: item.minutes })}
            />
          ))}
          <View className="border-t border-border-subtle">
            <SettingsSwitchRow
              icon="bolt.circle"
              label={ui.pressure}
              subtitle={ui.pressureHelp}
              value={settings.simulatorMemoryPressure}
              disabled={!operate || disabledFor("simulatorMemoryPressure")}
              onValueChange={(value) => write({ simulatorMemoryPressure: value })}
            />
          </View>
        </>
      ) : null}
      {ui.devices.map((device) => (
        <View key={device.deviceId} className="border-t border-border-subtle">
          <SettingsSwitchRow
            icon="iphone"
            label={device.name}
            subtitle={device.hold.action === "allow" ? ui.keep : `${ui.keep} · ${device.status}`}
            value={device.hold.action === "allow"}
            disabled={!operate}
            onValueChange={() => void applyControl(device.hold, device.toggle)}
          />
          {device.stop ? (
            <View className="px-4 pb-3">
              <Button
                label={ui.stop}
                accessibilityLabel={`${ui.stop} · ${device.name}`}
                fullWidth
                disabled={!operate}
                onPress={() => {
                  if (device.stop) void applyControl(device.stop, ui.stop);
                }}
              />
            </View>
          ) : null}
        </View>
      ))}
    </SettingsSection>
  );
}

function MixedValuesLabel(props: { readonly projectSelected: boolean }) {
  const gt = useGT();
  return (
    <Text
      accessibilityLabel={
        props.projectSelected
          ? gt`Selected project checkouts use different values`
          : gt`Selected environments use different values`
      }
      className="px-2 text-sm text-foreground-muted android:px-4"
    >
      <T>Mixed</T>
    </Text>
  );
}

/** Locked settings are refused when saved; say so before the user tries. */
function ManagedPolicyNotice(props: { readonly targets: readonly ScopedMobileSettingsTarget[] }) {
  const organizations = [
    ...new Set(
      props.targets.flatMap((target) => {
        const policy = target.environment.serverConfig.managedPolicy;
        return policy !== undefined && policy.lockedSettings.length > 0
          ? [policy.organization]
          : [];
      }),
    ),
  ];
  if (organizations.length === 0) return null;
  return (
    <Text className="px-2 text-sm text-foreground-muted android:px-4">
      <T>
        Some settings are managed by <Var>{organizations.join(", ")}</Var> and cannot be changed
        here.
      </T>
    </Text>
  );
}

function FleetCloneFolderRow(props: {
  readonly environmentId: EnvironmentId;
  readonly inheritedRoot: string;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const fetchStatus = useAtomCommand(mtalkFleetEnvironment.statusCommand, { reportFailure: false });
  const updateConfig = useAtomCommand(mtalkFleetEnvironment.updateConfig, { reportFailure: false });
  const [savedRoot, setSavedRoot] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const commitInFlight = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads this machine's Fleet clone folder override over RPC when the selected machine changes
  useEffect(() => {
    let cancelled = false;
    void fetchStatus({ environmentId: props.environmentId, input: {} }).then((res) => {
      if (cancelled || res._tag !== "Success") return;
      setSavedRoot(res.value.config.defaultCloneRoot);
      setDraft(res.value.config.defaultCloneRoot);
    });
    return () => {
      cancelled = true;
    };
  }, [props.environmentId, fetchStatus]);

  const commit = async (next: string | null) => {
    if (commitInFlight.current) return;
    commitInFlight.current = true;
    setSaving(true);
    const res = await updateConfig({
      environmentId: props.environmentId,
      input: { defaultCloneRoot: next },
    }).finally(() => {
      commitInFlight.current = false;
      setSaving(false);
    });
    if (res._tag === "Failure") {
      const err = squashAtomCommandFailure(res);
      Dialog.alert(
        gt`Could not save clone folder`,
        err instanceof Error ? err.message : gt`Try again.`,
      );
      return;
    }
    setSavedRoot(res.value.defaultCloneRoot);
    setDraft(res.value.defaultCloneRoot);
  };

  const trimmed = draft.trim();
  const dirty = savedRoot !== null && trimmed !== savedRoot;
  const canReset = savedRoot !== null && savedRoot !== props.inheritedRoot;
  const busy = props.disabled || saving || savedRoot === null;

  return (
    <View className="gap-2 border-b border-border px-4 py-3">
      <Text className="text-base font-medium text-foreground">{gt`Clone folder`}</Text>
      <Text className="text-xs text-foreground-muted">
        {gt`Auto-cloned repos on handoff land here (defaults to ${{ path: props.inheritedRoot }}).`}
      </Text>
      <AppTextInput
        accessibilityLabel={gt`Clone folder`}
        value={draft}
        onChangeText={setDraft}
        placeholder={props.inheritedRoot}
        editable={!busy}
        autoCapitalize="none"
        autoCorrect={false}
        className="min-h-10 rounded-xl px-3 py-2 text-base text-foreground"
        onEndEditing={() => {
          if (dirty) void commit(trimmed || null);
        }}
      />
      {dirty || canReset ? (
        <View className="flex-row gap-2 pt-1">
          {dirty ? (
            <Button
              label={gt`Save`}
              size="compact"
              loading={saving}
              disabled={busy}
              onPress={() => void commit(trimmed || null)}
            />
          ) : null}
          {canReset ? (
            <Button
              label={gt`Reset`}
              size="compact"
              tone="text"
              disabled={busy}
              onPress={() => void commit(null)}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
