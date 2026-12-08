import {
  EnvironmentId,
  MTALK_APP_PROJECT_ID,
  ProjectId,
  type MtalkConfigChange,
  type MtalkConfigDiff,
  type MtalkPendingChange,
} from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mac = EnvironmentId.make("mac");
const laptop = EnvironmentId.make("laptop");

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    projects: [] as Array<{ id: string; environmentId: string; title: string }>,
    machines: [] as Array<{ environmentId: string; label: string }>,
    environments: [] as Array<{
      environmentId: string;
      label: string;
      connection: { phase: string };
    }>,
    canOperate: true,
    canWrite: true,
    acted: new Set<string>() as ReadonlySet<string>,
    query: {
      data: null as null | { changes: MtalkConfigChange[]; pending: MtalkPendingChange[] },
      error: null as string | null,
      isPending: false,
      isSuccess: true,
    },
    refresh: vi.fn(),
    selectDetail: vi.fn(),
    openSettings: vi.fn(),
    alert: vi.fn(),
    revert: vi.fn(async (..._args: unknown[]) => ({ _tag: "Success" })),
    confirm: vi.fn(async (..._args: unknown[]) => ({ _tag: "Success" })),
    serverConfig: { scratchWorkspaceRoot: "/scratch" } as null | { scratchWorkspaceRoot: string },
    savePreferences: vi.fn(),
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: Children,
  ScrollView: Children,
  Modal: ({ children }: { children?: ReactNode }) => <div role="dialog">{children}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({}),
  useFocusEffect: (effect: () => void) => effect(),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => (atom === "acted" ? mocks.acted : mocks.canWrite),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: (props: {
    label: string;
    disabled?: boolean;
    loading?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={props.disabled || props.loading} onClick={props.onPress}>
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
vi.mock("../../features/settings/settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({ selectedTargets: mocks.machines }),
}));
vi.mock("../../features/layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => mocks.selectDetail,
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "request-1" }));
vi.mock("../../state/entities", () => ({
  useProjects: () => mocks.projects,
  useEnvironmentServerConfig: () => mocks.serverConfig,
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: mocks.environments }),
}));
vi.mock("../../state/session", () => ({
  useEnvironmentsWithScope: (environments: Array<{ environmentId: string }>) =>
    new Set(mocks.canOperate ? environments.map((entry) => entry.environmentId) : []),
}));
// Each list answers with as many changes as it asked for, like the server, keeping its identity.
vi.mock("../../state/query", () => {
  type Data = NonNullable<typeof mocks.query.data>;
  const answers = new WeakMap<Data, Map<number, Data>>();
  const answer = (data: Data, limit: number) => {
    const byLimit = answers.get(data) ?? new Map<number, Data>();
    answers.set(data, byLimit);
    const found = byLimit.get(limit) ?? { ...data, changes: data.changes.slice(0, limit) };
    byLimit.set(limit, found);
    return found;
  };
  return {
    useEnvironmentQuery: (list: { limit?: number } | null) =>
      list === null
        ? { data: null, error: null, isPending: false, isSuccess: false, refresh: mocks.refresh }
        : {
            ...mocks.query,
            data: mocks.query.data && answer(mocks.query.data, list.limit ?? 50),
            refresh: mocks.refresh,
          },
  };
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { label: "revert" | "confirm" }) => mocks[command.label],
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: () => ({ _tag: "Success", value: { lastThreadProject: undefined } }),
  },
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: {},
  saveMobilePreferences: {},
}));
vi.mock("@t3tools/client-runtime/state/runtime", async (original) => ({
  ...(await original<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand: (...args: unknown[]) => mocks.savePreferences(...args),
}));
vi.mock("./state", () => ({
  mtalkAppEnvironment: {
    changes: ({ input }: { input: { limit?: number } }) => ({ ...input }),
    acted: () => "acted",
    revert: { label: "revert", permissionAtom: () => ({}) },
    confirm: { label: "confirm", permissionAtom: () => ({}) },
  },
}));

import { useRememberThreadProject } from "../../features/threads/useRememberThreadProject";
import { MtalkRecentChangesRouteScreen } from "./RecentChangesScreen";
import { settingsChatTargets } from "./settingsChatProject";
import { useMtalkAppSettingsSections } from "./settingsSection";

let container: HTMLDivElement;
let root: Root;

const reserved = (environmentId: string) => ({
  id: MTALK_APP_PROJECT_ID,
  environmentId,
  title: "Your mTalk App",
});
const studio = { environmentId: mac, label: "Studio" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.projects = [{ id: "code", environmentId: mac, title: "code" }, reserved(mac)];
  mocks.machines = [studio];
  mocks.environments = [{ ...studio, connection: { phase: "connected" } }];
  mocks.canOperate = true;
  mocks.canWrite = true;
  mocks.acted = new Set();
  mocks.query = {
    data: { changes: [], pending: [] },
    error: null,
    isPending: false,
    isSuccess: true,
  };
  mocks.serverConfig = { scratchWorkspaceRoot: "/scratch" };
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
            <button onClick={row.onPress}>
              {row.label} · {row.value}
            </button>
          </li>
        )),
      )}
    </ul>
  );
}

const buttons = () => [...container.querySelectorAll("button")];
const button = (label: string, scope: ParentNode = container) =>
  [...scope.querySelectorAll("button")].find((entry) => entry.textContent === label);
const renderScreen = (environmentId: EnvironmentId | undefined = mac) =>
  act(() =>
    root.render(
      <MtalkRecentChangesRouteScreen
        route={{ key: "r", name: "SettingsMtalkAppChanges", params: { environmentId } } as never}
      />,
    ),
  );

const diff = {
  scope: "serverSettings" as const,
  path: "enableAssistantStreaming",
  before: false,
  after: true,
  beforeExists: true,
  afterExists: true,
};
const sharedPrefix = "/Users/me/Library/Application Support/mcp/servers/shared/configuration/";
const longDiff = {
  scope: "mcpServers" as const,
  path: "servers",
  before: { github: { command: "npx", args: [sharedPrefix + "github-old.json"] } },
  after: { github: { command: "npx", args: [sharedPrefix + "github-new-SECOND-SERVER.json"] } },
  beforeExists: true,
  afterExists: true,
};
const change = (changeId: string, overrides: Partial<MtalkConfigChange> = {}) => ({
  changeId,
  diff,
  tier: "tier1" as const,
  actor: "thread-1",
  appliedAt: "2026-12-08T00:00:00.000Z",
  revertedAt: null,
  ...overrides,
});
const pending = (diffValue: MtalkConfigDiff = diff): MtalkPendingChange => ({
  pendingId: "p1",
  confirmationToken: "token-1",
  diff: diffValue,
  actor: "thread-1",
  expiresAt: "2026-12-08T00:15:00.000Z",
});
const setData = (changes: MtalkConfigChange[], pendingChanges: MtalkPendingChange[] = []) => {
  mocks.query = { ...mocks.query, data: { changes, pending: pendingChanges } };
};

describe("settingsChatTargets", () => {
  it("finds Your mTalk App on each shown machine, with its name", () => {
    const projects = [
      { id: ProjectId.make("code"), environmentId: mac },
      { id: MTALK_APP_PROJECT_ID, environmentId: laptop },
      { id: MTALK_APP_PROJECT_ID, environmentId: mac },
    ];
    expect(
      settingsChatTargets(projects, [studio, { environmentId: laptop, label: "Laptop" }]),
    ).toEqual([
      { environmentId: mac, project: projects[2], label: "Studio" },
      { environmentId: laptop, project: projects[1], label: "Laptop" },
    ]);
    expect(settingsChatTargets(projects.slice(0, 1), [studio])).toEqual([]);
  });
});

describe("Settings: Your mTalk App", () => {
  it("opens the new-task screen on Your mTalk App, naming the machine", () => {
    act(() => root.render(<SectionsProbe />));
    expect(buttons().map((entry) => entry.textContent)).toEqual([
      "Ask mTalk · Studio",
      "Recent changes · Studio",
    ]);
    act(() => button("Ask mTalk · Studio")!.click());
    expect(mocks.selectDetail).toHaveBeenCalledWith({
      name: "Thread",
      params: {
        draft: expect.objectContaining({ environmentId: "mac", projectId: MTALK_APP_PROJECT_ID }),
      },
    });
    act(() => button("Recent changes · Studio")!.click());
    expect(mocks.openSettings).toHaveBeenCalledWith({}, "SettingsMtalkAppChanges", {
      environmentId: mac,
    });
  });

  it("gives each machine its own rows, pinned to that machine", () => {
    mocks.projects = [reserved(mac), reserved(laptop)];
    mocks.machines = [studio, { environmentId: laptop, label: "Laptop" }];
    act(() => root.render(<SectionsProbe />));
    expect(buttons().map((entry) => entry.textContent)).toEqual([
      "Ask mTalk · Studio",
      "Recent changes · Studio",
      "Ask mTalk · Laptop",
      "Recent changes · Laptop",
    ]);
    act(() => button("Recent changes · Laptop")!.click());
    expect(mocks.openSettings).toHaveBeenCalledWith({}, "SettingsMtalkAppChanges", {
      environmentId: laptop,
    });
  });

  it("keeps Recent changes without permission to start a thread", () => {
    mocks.canOperate = false;
    act(() => root.render(<SectionsProbe />));
    expect(buttons().map((entry) => entry.textContent)).toEqual(["Recent changes · Studio"]);
  });

  it("is left out where no machine has Your mTalk App", () => {
    mocks.projects = [{ id: "code", environmentId: mac, title: "code" }];
    act(() => root.render(<SectionsProbe />));
    expect(container.querySelectorAll("button")).toHaveLength(0);
  });
});

describe("Recent changes", () => {
  it("undoes a tier-1 change directly and names the machine", async () => {
    setData([change("c1"), change("c0", { actor: "client:abc", revertedAt: "2026-12-07" })]);
    renderScreen();
    expect(container.textContent).toContain("On Studio");
    expect(container.textContent).toContain("false → true");
    expect(container.textContent).toContain("Agent thread");
    expect(container.textContent).toContain("Undone");

    await act(async () => button("Undo")!.click());
    expect(mocks.revert).toHaveBeenCalledWith({ environmentId: mac, input: { changeId: "c1" } });
    expect(mocks.alert).not.toHaveBeenCalled();
  });

  it("shows the whole new value of a long change before Approve can apply it", async () => {
    setData([], [pending(longDiff)]);
    renderScreen();
    expect(container.textContent).not.toContain("SECOND-SERVER");
    act(() => button("Approve")!.click());
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("github-new-SECOND-SERVER.json");
    expect(dialog.textContent).toContain("github-old.json");
    expect(dialog.textContent).toContain("can run code on Studio.");
    expect(mocks.confirm).not.toHaveBeenCalled();

    await act(async () => button("Approve", dialog)!.click());
    expect(mocks.confirm).toHaveBeenCalledWith({
      environmentId: mac,
      input: { pendingId: "p1", confirmationToken: "token-1" },
    });
  });

  it("cancels a review without applying anything", () => {
    setData([change("c1", { tier: "tier2", diff: longDiff })]);
    renderScreen();
    act(() => button("Undo")!.click());
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("After undo");
    act(() => button("Cancel", dialog)!.click());
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(mocks.revert).not.toHaveBeenCalled();
  });

  it("lets a cut-short row show its full values", () => {
    setData([change("c1", { diff: longDiff })]);
    renderScreen();
    act(() => button("Show full values")!.click());
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("github-new-SECOND-SERVER.json");
    expect(button("Undo", dialog)).toBeUndefined();
  });

  it("reports the server's reason when Undo is refused", async () => {
    setData([change("c1")]);
    const { AsyncResult } = await import("effect/reactivity");
    const Cause = await import("effect/Cause");
    mocks.revert.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail({ message: "Config changed since this change." })) as never,
    );
    renderScreen();
    await act(async () => button("Undo")!.click());
    expect(mocks.alert).toHaveBeenCalledWith(
      "Could not undo the change",
      "Config changed since this change.",
    );
  });

  it("disables Undo and Approve without settings write access", () => {
    mocks.canWrite = false;
    setData([change("c1")], [pending()]);
    renderScreen();
    expect(button("Undo")!.disabled).toBe(true);
    expect(button("Approve")!.disabled).toBe(true);
  });

  it("keeps the last list, read-only, while the machine is disconnected", () => {
    setData([change("c1")]);
    renderScreen();
    mocks.environments = [{ ...studio, connection: { phase: "disconnected" } }];
    mocks.query = { data: null, error: "Offline", isPending: false, isSuccess: false };
    renderScreen();
    expect(container.textContent).toContain("serverSettings.enableAssistantStreaming");
    expect(container.textContent).toContain("This machine is disconnected");
    expect(button("Undo")!.disabled).toBe(true);
    expect(button("Refresh")!.disabled).toBe(true);
  });

  it("keeps a done row's button off until the list shows it, and says so", () => {
    setData([change("c1"), change("c2")]);
    mocks.acted = new Set(["c1"]);
    renderScreen();
    expect(container.textContent).toContain("Done. Refresh if the list has not updated yet.");
    const undo = buttons().filter((entry) => entry.textContent === "Undo");
    expect(undo.map((entry) => entry.disabled)).toEqual([true, false]);
  });

  it("turns the review's confirm button off when the machine disconnects", async () => {
    setData([change("c1", { tier: "tier2", diff: longDiff })]);
    renderScreen();
    act(() => button("Undo")!.click());
    const confirm = () => button("Undo change", container.querySelector('[role="dialog"]')!)!;
    expect(confirm().disabled).toBe(false);
    mocks.environments = [{ ...studio, connection: { phase: "disconnected" } }];
    renderScreen();
    expect(confirm().disabled).toBe(true);
    await act(async () => confirm().click());
    expect(mocks.revert).not.toHaveBeenCalled();
  });

  it("reaches every retained change past the latest 50", () => {
    setData(Array.from({ length: 60 }, (_, index) => change(`c${index}`)));
    renderScreen();
    act(() => button("Show more")!.click());
    act(() => button("Show more")!.click());
    expect(buttons().filter((entry) => entry.textContent === "Undo")).toHaveLength(60);
    expect(button("Show more")).toBeUndefined();
  });

  it("refreshes on request and shows 20 changes, then more", () => {
    setData(Array.from({ length: 25 }, (_, index) => change(`c${index}`)));
    renderScreen();
    act(() => button("Refresh")!.click());
    expect(mocks.refresh).toHaveBeenCalled();
    expect(buttons().filter((entry) => entry.textContent === "Undo")).toHaveLength(20);
    act(() => button("Show more")!.click());
    expect(buttons().filter((entry) => entry.textContent === "Undo")).toHaveLength(25);
    expect(button("Show more")).toBeUndefined();
  });
});

describe("useRememberThreadProject", () => {
  function RememberProbe(props: { project: { id: string; environmentId: string } }) {
    useRememberThreadProject(props.project as never);
    return null;
  }

  it("remembers an ordinary project", () => {
    act(() => root.render(<RememberProbe project={{ id: "code", environmentId: mac }} />));
    expect(mocks.savePreferences).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      lastThreadProject: { environmentId: mac, projectId: "code" },
    });
  });

  it("never remembers Your mTalk App", () => {
    act(() => root.render(<RememberProbe project={reserved(mac)} />));
    expect(mocks.savePreferences).not.toHaveBeenCalled();
  });
});
