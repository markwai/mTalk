import {
  EnvironmentId,
  MTALK_APP_PROJECT_ID,
  type MtalkConfigChange,
  type MtalkPendingChange,
} from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mac = EnvironmentId.make("mac");

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    project: null as null | { id: string; environmentId: string; title: string },
    changes: [] as MtalkConfigChange[],
    pending: [] as MtalkPendingChange[],
    selectDetail: vi.fn(),
    openSettings: vi.fn(),
    alert: vi.fn(),
    revert: vi.fn(async (..._args: unknown[]) => ({ _tag: "Success" })),
    confirm: vi.fn(async (..._args: unknown[]) => ({ _tag: "Success" })),
  },
}));

vi.mock("react-native", () => ({ View: Children }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: (props: { label: string; disabled?: boolean; onPress: () => void }) => (
    <button disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: mocks.alert }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/RelativeTime", () => ({ RelativeTime: () => "just now" }));
vi.mock("../../features/settings/components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("../../features/settings/components/SettingsSection", () => ({
  SettingsSection: ({ title, children }: { title?: string; children?: ReactNode }) => (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  ),
}));
vi.mock("../../features/settings/settings-navigation", () => ({
  openSettings: mocks.openSettings,
}));
vi.mock("../../features/layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => mocks.selectDetail,
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "request-1" }));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: { changes: mocks.changes, pending: mocks.pending },
    error: null,
    isSuccess: true,
  }),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { label: "revert" | "confirm" }) => mocks[command.label],
}));
vi.mock("./state", () => ({
  mtalkAppEnvironment: {
    changes: () => ({}),
    revert: { label: "revert", permissionAtom: () => ({}) },
    confirm: { label: "confirm", permissionAtom: () => ({}) },
  },
}));
vi.mock("./settingsChatProject", () => ({ useSettingsChatProject: () => mocks.project }));

import { MtalkRecentChangesRouteScreen } from "./RecentChangesScreen";
import { useMtalkAppSettingsSections } from "./settingsSection";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.project = { id: MTALK_APP_PROJECT_ID, environmentId: mac, title: "Your mTalk App" };
  mocks.changes = [];
  mocks.pending = [];
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
});

function SectionsProbe() {
  return (
    <ul>
      {useMtalkAppSettingsSections().flatMap((section) =>
        section.rows.map((row) => (
          <li key={row.id}>
            <button onClick={row.onPress}>{row.label}</button>
          </li>
        )),
      )}
    </ul>
  );
}

const button = (label: string) =>
  [...container.querySelectorAll("button")].find((entry) => entry.textContent === label);

const diff = {
  scope: "serverSettings" as const,
  path: "enableAssistantStreaming",
  before: false,
  after: true,
  beforeExists: true,
  afterExists: true,
};

describe("Settings: Your mTalk App", () => {
  it("opens the new-task screen on Your mTalk App", () => {
    act(() => root.render(<SectionsProbe />));
    act(() => button("Ask mTalk")!.click());
    expect(mocks.selectDetail).toHaveBeenCalledWith({
      name: "Thread",
      params: {
        draft: expect.objectContaining({
          environmentId: "mac",
          projectId: MTALK_APP_PROJECT_ID,
        }),
      },
    });
    act(() => button("Recent changes")!.click());
    expect(mocks.openSettings).toHaveBeenCalledWith({}, "SettingsMtalkAppChanges");
  });

  it("is left out where no machine has Your mTalk App", () => {
    mocks.project = null;
    act(() => root.render(<SectionsProbe />));
    expect(container.querySelectorAll("button")).toHaveLength(0);
  });
});

describe("Recent changes", () => {
  it("undoes a change and approves a pending one", async () => {
    mocks.changes = [
      {
        changeId: "c1",
        diff,
        tier: "tier1",
        actor: "thread-1",
        appliedAt: "2026-12-08T00:00:00.000Z",
        revertedAt: null,
      },
      {
        changeId: "c0",
        diff,
        tier: "tier1",
        actor: "client:abc",
        appliedAt: "2026-12-07T00:00:00.000Z",
        revertedAt: "2026-12-07T01:00:00.000Z",
      },
    ];
    mocks.pending = [
      {
        pendingId: "p1",
        confirmationToken: "token-1",
        diff: { ...diff, scope: "mcpServers", path: "github", beforeExists: false },
        actor: "thread-1",
        expiresAt: "2026-12-08T00:15:00.000Z",
      },
    ];
    act(() => root.render(<MtalkRecentChangesRouteScreen />));
    expect(container.textContent).toContain("serverSettings.enableAssistantStreaming");
    expect(container.textContent).toContain("false → true");
    expect(container.textContent).toContain("unset → true");
    expect(container.textContent).toContain("Undone");
    expect(container.querySelectorAll("button")).toHaveLength(2);

    await act(async () => button("Undo")!.click());
    expect(mocks.revert).toHaveBeenCalledWith({ environmentId: mac, input: { changeId: "c1" } });
    await act(async () => button("Approve")!.click());
    expect(mocks.confirm).toHaveBeenCalledWith({
      environmentId: mac,
      input: { pendingId: "p1", confirmationToken: "token-1" },
    });
    expect(mocks.alert).not.toHaveBeenCalled();
  });

  it("reports the server's reason when Undo is refused", async () => {
    mocks.changes = [
      {
        changeId: "c1",
        diff,
        tier: "tier1",
        actor: "thread-1",
        appliedAt: "2026-12-08T00:00:00.000Z",
        revertedAt: null,
      },
    ];
    const { AsyncResult } = await import("effect/reactivity");
    const Cause = await import("effect/Cause");
    mocks.revert.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail({ message: "Config changed since this change." })) as never,
    );
    act(() => root.render(<MtalkRecentChangesRouteScreen />));
    await act(async () => button("Undo")!.click());
    expect(mocks.alert).toHaveBeenCalledWith(
      "Could not undo the change",
      "Config changed since this change.",
    );
  });
});
