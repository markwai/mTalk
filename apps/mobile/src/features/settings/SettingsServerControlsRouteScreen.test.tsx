import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type FleetSettingsSnapshot,
  ProjectId,
  ProviderInstanceId,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    branchNaming: { onChange: (_patch: ServerSettingsPatch) => {} },
    updateSettings: vi.fn(),
    alert: vi.fn(),
    deviceState: vi.fn(),
    targets: [] as ReturnType<typeof environment>[],
    readOnly: new Set<string>(),
    projectSelected: false,
  },
}));

vi.mock("react-native", () => ({
  View: Children,
  Alert: { alert: mocks.alert },
  Pressable: ({
    children,
    disabled,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    disabled?: boolean;
    onPress: () => void;
    accessibilityLabel?: string;
  }) => (
    <button disabled={disabled} onClick={onPress} aria-label={accessibilityLabel}>
      {children}
    </button>
  ),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => AsyncResult.success({}),
  useAtomSet: () => () => {},
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: {},
  saveMobilePreferences: {},
}));
vi.mock("./components/AutoSettleDaysField", () => ({ AutoSettleDaysField: () => null }));
vi.mock("./components/IssueTrackerSection", () => ({ IssueTrackerSection: () => null }));
vi.mock("./components/SourceControlProvidersSection", () => ({
  SourceControlProvidersSection: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: () =>
    new Set(
      mocks.targets
        .map((target) => target.environmentId)
        .filter((environmentId) => !mocks.readOnly.has(environmentId)),
    ),
}));
vi.mock("../../state/device", () => ({
  deviceEnvironment: { state: () => ({}), simulatorCleanup: { permissionAtom: () => true } },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: mocks.deviceState() ?? null }),
  formatEnvironmentQueryError: () => "Connection lost",
}));
vi.mock("../../state/server", () => ({ serverEnvironment: { updateSettings: {} } }));
vi.mock("../../state/environments", () => ({ useEnvironments: () => ({ environments: [] }) }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: unknown) =>
    cmd === "fleet-status" || cmd === "fleet-update-config"
      ? () => Promise.resolve({ _tag: "Failure" as const })
      : mocks.updateSettings,
}));
vi.mock("../threads/thread-settings-options", () => ({
  RUNTIME_MODE_CHOICES: [],
  withManagedRuntimeModeLimits: (choices: readonly unknown[]) => choices,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: Children,
  AppTextInput: () => null,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: mocks.alert }));
vi.mock("../../mtalk/fleetState", () => ({
  mtalkFleetEnvironment: {
    statusCommand: "fleet-status",
    updateConfig: "fleet-update-config",
  },
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => ({
    title: "Filter",
    icon: "line.3.horizontal.decrease.circle",
    items: [],
  }),
}));
vi.mock("./components/DatabaseStorageNotice", () => ({ DatabaseStorageNotice: () => null }));
vi.mock("./components/SettingsSection", () => ({
  SettingsSection: ({ children, trailing }: { children?: ReactNode; trailing?: ReactNode }) => (
    <>
      {trailing}
      {children}
    </>
  ),
}));
vi.mock("../../components/ui/ListChoiceRow", () => ({ ListChoiceRow: () => null }));
vi.mock("./components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: ({
    label,
    value,
    disabled,
    onValueChange,
  }: {
    label: string;
    value: boolean | null;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <button
      role="switch"
      aria-checked={value ?? "mixed"}
      disabled={disabled}
      onClick={() => onValueChange(!value)}
    >
      {label}
    </button>
  ),
}));
vi.mock("./components/SettingsRow", () => ({ SettingsRow: () => null }));
vi.mock("./components/BranchNamingSettings", () => ({
  BranchNamingSettings: (props: { onChange: (patch: ServerSettingsPatch) => void }) => {
    mocks.branchNaming.onChange = props.onChange;
    return null;
  },
}));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    selectedTargets: mocks.targets,
    projectGroups: [
      {
        key: "project",
        label: "Project",
        members: mocks.targets.flatMap(({ environmentId }) =>
          ["project", "second-checkout"].map((id) => ({
            project: { environmentId, id, workspaceRoot: `/work/${id}` },
          })),
        ),
      },
    ],
    selectedProjectKey: mocks.projectSelected ? "project" : null,
  }),
}));

import { filterMobileScopedFleetWrites } from "../../mtalk/settings/fleetSettingsStore";
import {
  SettingsEnvironmentMaintenanceRouteScreen,
  SettingsThreadsRouteScreen,
  SettingsWorktreesRouteScreen,
} from "./SettingsServerControlsRouteScreen";

function environment(environmentId: string, label: string) {
  return {
    environmentId,
    label,
    connection: { phase: "connected" },
    serverConfig: {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultAutoPull: false,
        sidebarAutoSettleOnMerge: false,
      },
      environment: {
        capabilities: {
          projectSettingsOverrides: true,
          threadAutoSettlement: true,
          simulatorCleanup: true,
        },
      },
    },
  };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.targets = [environment("local", "Local")];
  mocks.projectSelected = false;
  mocks.readOnly = new Set();
  mocks.alert.mockReset();
  mocks.deviceState.mockReset();
  mocks.updateSettings.mockReset();
  mocks.updateSettings.mockResolvedValue(AsyncResult.success(undefined));
});

afterEach(() => {
  act(() => root.unmount());
});

describe("SettingsServerControlsRouteScreen", () => {
  it("reports a failed per-device action", async () => {
    mocks.deviceState.mockReturnValue({
      simulatorCleanup: [
        {
          name: "iPhone",
          deviceId: "test",
          bootId: "boot",
          idleSince: 1,
          stopAt: null,
          keepRunning: false,
        },
      ],
    });
    mocks.updateSettings.mockResolvedValue({ _tag: "Failure" });
    act(() => root.render(<SettingsEnvironmentMaintenanceRouteScreen />));
    for (const [button, title] of [
      ["iPhone", "Keep running"],
      ["Stop idle", "Stop idle"],
    ]) {
      const target = [...container.querySelectorAll("button")].find(
        (item) => item.textContent === button,
      );
      await act(async () => target?.click());
      expect(mocks.alert).toHaveBeenLastCalledWith(title, "Connection lost");
    }
  });

  it("opts into simulator cleanup for a single supported Mac only", async () => {
    const mac = environment("mac", "Mac");
    mocks.targets = [mac, environment("other", "Other")];
    const findCleanup = () =>
      [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
        (button) => button.textContent === "Auto-stop idle simulators",
      );
    act(() => root.render(<SettingsEnvironmentMaintenanceRouteScreen />));
    expect(findCleanup()).toBeUndefined();
    mocks.targets = [mac];
    act(() => root.render(<SettingsEnvironmentMaintenanceRouteScreen key="single" />));
    expect(findCleanup()?.getAttribute("aria-checked")).toBe("false");
    await act(async () => findCleanup()?.click());
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "mac",
      input: { patch: { simulatorIdleMinutes: 30 } },
    });
    mac.serverConfig.environment.capabilities.simulatorCleanup = false;
    act(() => root.render(<SettingsEnvironmentMaintenanceRouteScreen key="old" />));
    expect(findCleanup()).toBeUndefined();
  });

  it("sends a draft saved during a pending write once that write settles", async () => {
    const pending = Promise.withResolvers<AsyncResult.Success<void>>();
    mocks.updateSettings.mockReturnValueOnce(pending.promise);
    act(() => root.render(<SettingsWorktreesRouteScreen />));

    act(() => mocks.branchNaming.onChange({ branchNamingMode: "custom" }));
    act(() => mocks.branchNaming.onChange({ branchNameInstructions: "Use issue IDs." }));
    expect(mocks.updateSettings).toHaveBeenCalledOnce();

    await act(async () => pending.resolve(AsyncResult.success(undefined)));

    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({
      environmentId: "local",
      input: {
        patch: { branchNamingMode: "custom", branchNameInstructions: "Use issue IDs." },
      },
    });
  });

  it("disables auto-settle when a selected environment cannot save settings", () => {
    const remote = environment("remote", "Remote");
    // Auto-settle rows skip a server without auto-settlement, but the page still saves to it.
    remote.serverConfig.environment.capabilities.threadAutoSettlement = false;
    mocks.targets = [environment("local", "Local"), remote];
    mocks.readOnly = new Set(["remote"]);
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const autoSettle = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Auto-settle merged threads",
    )!;
    expect(autoSettle.disabled).toBe(true);
  });

  it("renders per-row FleetSettingBadge controls and filters multi-Mac mobile fleet writes", () => {
    const fleetSnapshot: FleetSettingsSnapshot = {
      fleetConnected: true,
      writable: true,
      devServerBlocked: false,
      pausedReason: null,
      configRepoFullName: "markwai/mtalk-config",
      lastSyncedAt: "2026-12-11T10:00:00.000Z",
      lastError: null,
      pendingPushCount: 0,
      overrideKeys: ["defaultThreadEnvMode"],
      entries: {
        defaultThreadEnvMode: { status: "local-override", pendingSync: false },
        responseStreamingMode: { status: "fleet", pendingSync: false },
        autoResumeLimitedThreads: { status: "fleet", pendingSync: false },
      },
      joinConflicts: [],
    };
    const macA = environment("mac-a", "Mac A") as ReturnType<typeof environment> & {
      serverConfig: {
        mtalkFleetSettings?: boolean;
        mtalkFleetSettingsSnapshot?: FleetSettingsSnapshot;
      };
    };
    macA.serverConfig.mtalkFleetSettings = true;
    macA.serverConfig.mtalkFleetSettingsSnapshot = fleetSnapshot;
    mocks.targets = [macA];

    act(() => root.render(<SettingsThreadsRouteScreen />));
    const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")].map(
      (btn) => btn.textContent,
    );
    expect(buttons).toContain("Local only ×");
    expect(buttons).toContain("Override on this Mac");

    const macB = environment("mac-b", "Mac B") as typeof macA;
    macB.serverConfig.mtalkFleetSettings = true;
    macB.serverConfig.mtalkFleetSettingsSnapshot = {
      ...fleetSnapshot,
      overrideKeys: [],
      entries: {
        ...fleetSnapshot.entries,
        defaultThreadEnvMode: { status: "fleet", pendingSync: false },
      },
      joinConflicts: [
        {
          entryKey: "fastWorktreeCheckout",
          destructive: false,
          localValue: true,
          fleetValue: false,
        },
      ],
    };

    mocks.targets = [macA, macB];
    act(() => root.render(<SettingsThreadsRouteScreen key="multi" />));
    const multiText = container.textContent ?? "";
    expect(multiText).toContain("1 local override");
    expect(multiText).toContain("Fleet");
    expect(multiText).toContain("Fast worktree checkout");
    expect(multiText).toContain("This Mac");
    const macC = environment("mac-c", "Mac C") as typeof macA;
    macC.serverConfig.mtalkFleetSettings = true;
    macC.serverConfig.mtalkFleetSettingsSnapshot = {
      ...fleetSnapshot,
      overrideKeys: [],
    };

    const filtered = filterMobileScopedFleetWrites([macA, macB, macC] as never, [
      {
        environmentId: EnvironmentId.make("mac-a"),
        patch: { defaultThreadEnvMode: "worktree", keepAwakeWhileAgentsWork: true },
      },
      {
        environmentId: EnvironmentId.make("mac-b"),
        patch: {
          defaultThreadEnvMode: "worktree",
          storageCleanup: DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeCleanup: { mode: "off" as const },
          keepAwakeWhileAgentsWork: true,
        },
      },
      {
        environmentId: EnvironmentId.make("mac-c"),
        patch: {
          defaultThreadEnvMode: "worktree",
          storageCleanup: DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeCleanup: { mode: "off" as const },
          keepAwakeWhileAgentsWork: true,
        },
      },
    ]);
    // mac-a skips overridden defaultThreadEnvMode; mac-b keeps BOTH composite cleanup fields; mac-c deduplicates fleet keys.
    expect(filtered).toEqual([
      { environmentId: EnvironmentId.make("mac-a"), patch: { keepAwakeWhileAgentsWork: true } },
      {
        environmentId: EnvironmentId.make("mac-b"),
        patch: {
          defaultThreadEnvMode: "worktree",
          storageCleanup: DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeCleanup: { mode: "off" },
          keepAwakeWhileAgentsWork: true,
        },
      },
      { environmentId: EnvironmentId.make("mac-c"), patch: { keepAwakeWhileAgentsWork: true } },
    ]);
  });

  it("distinguishes approvals for the same tool in two checkouts on one environment", async () => {
    const remote = environment("remote", "Remote");
    const approval = {
      projectId: ProjectId.make("project"),
      instanceId: ProviderInstanceId.make("codex"),
      server: "t3-code-direct",
      tool: "delegate_task",
    } as const;
    const second = { ...approval, projectId: ProjectId.make("second-checkout") };
    remote.serverConfig.settings.codexMcpToolApprovals = [approval, second];
    mocks.targets = [environment("local", "Local"), remote];
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const header = container.querySelector<HTMLButtonElement>(
      'button[aria-label="mTalk tools, 2 always allowed"]',
    )!;
    expect(container.textContent).not.toContain("delegate_task");
    act(() => header.click());
    const revoke = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Revoke approval for delegate_task · /work/second-checkout · Codex · Remote"]',
    )!;
    await act(async () => revoke.click());

    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "remote",
      input: { patch: { revokeCodexMcpToolApprovals: [second] } },
    });
  });

  it("resets only visible approvals in one write per environment", async () => {
    const local = environment("local", "Local");
    const remote = environment("remote", "Remote");
    const delegate = {
      projectId: ProjectId.make("project"),
      instanceId: ProviderInstanceId.make("codex"),
      server: "t3-code-direct",
      tool: "delegate_task",
    } as const;
    const schedule = { ...delegate, server: "t3-code", tool: "schedule_task" } as const;
    local.serverConfig.settings.codexMcpToolApprovals = [
      delegate,
      schedule,
      { ...delegate, projectId: ProjectId.make("another-project") },
    ];
    remote.serverConfig.settings.codexMcpToolApprovals = [schedule];
    mocks.targets = [local, remote];
    mocks.projectSelected = true;
    act(() => root.render(<SettingsThreadsRouteScreen />));
    const header = container.querySelector<HTMLButtonElement>(
      'button[aria-label="mTalk tools, 3 always allowed"]',
    )!;
    act(() => header.click());
    const reset = container.querySelector<HTMLButtonElement>('button[aria-label="Reset all"]')!;
    await act(async () => reset.click());
    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "local",
      input: { patch: { revokeCodexMcpToolApprovals: [delegate, schedule] } },
    });
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "remote",
      input: { patch: { revokeCodexMcpToolApprovals: [schedule] } },
    });
  });
});
