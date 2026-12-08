import {
  EnvironmentId,
  MTALK_APP_PROJECT_ID,
  ProjectId,
  type MtalkConfigChange,
  type MtalkPendingChange,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import type { CommandPaletteActionItem } from "../../components/CommandPalette.logic";

const mac = EnvironmentId.make("mac");
const laptop = EnvironmentId.make("laptop");

const state = vi.hoisted(() => ({
  projects: [] as Array<{
    id: ProjectId;
    environmentId: EnvironmentId;
    title: string;
    workspaceRoot: string;
  }>,
  changes: [] as MtalkConfigChange[],
  pending: [] as MtalkPendingChange[],
  docs: [] as Array<{ path: string; text: string }>,
  threads: [] as Array<{
    id: string;
    environmentId: EnvironmentId;
    projectId: ProjectId;
    archivedAt: string | null;
  }>,
  scope: {
    scope: { kind: "environment" as string },
    environment: { environmentId: "mac", label: "Studio" } as null | {
      environmentId: string;
      label: string;
    },
    environments: [] as Array<{ environmentId: string; label: string }>,
  },
  canOperate: true,
  canWrite: true,
  connected: true,
  waiting: false,
  acted: new Set<string>() as ReadonlySet<string>,
  create: vi.fn(async (..._args: unknown[]) => null),
  revert: vi.fn(async (..._args: unknown[]) => ({ _tag: "Success" })),
  confirm: vi.fn(async (..._args: unknown[]) => ({ _tag: "Success" })),
  docsSearch: vi.fn(async (..._args: unknown[]) => ({ _tag: "Success" })),
}));

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => state.projects) as never,
  useQuietThreadShells: (() => state.threads) as never,
  useDelegatedUnderParent: () => new Set<string>(),
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => state.canOperate,
  useEnvironmentsWithScope: ((environments: ReadonlyArray<{ environmentId: EnvironmentId }>) =>
    new Set(
      state.canOperate ? environments.map((environment) => environment.environmentId) : [],
    )) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => mac,
  useEnvironment: (() => ({
    label: "Studio",
    connection: { phase: state.connected ? "connected" : "disconnected" },
  })) as never,
  useEnvironmentIdentities: (() => [
    { environmentId: mac, label: "Studio" },
    { environmentId: laptop, label: "Laptop" },
  ]) as never,
}));
vi.mock(import("~/hooks/useHandleNewThread"), async (original) => ({
  ...(await original()),
  useNewThreadHandler: (() => state.create) as never,
}));
vi.mock(import("~/components/settings/SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => state.scope) as never,
}));
// The server answers these; each test sets what it says.
vi.mock(import("./state"), async () => {
  const { Atom: AtomModule, AsyncResult: Result } = await import("effect/reactivity");
  const allowed = () => AtomModule.make(state.canWrite);
  return {
    mtalkAppEnvironment: {
      changes: (({ input }: { input: { limit?: number } }) =>
        AtomModule.make(() => {
          const result = Result.success({
            changes: state.changes.slice(0, input.limit ?? 50),
            pending: state.pending,
          });
          return state.waiting ? Result.waiting(result) : result;
        })) as never,
      acted: (() => AtomModule.make(() => state.acted)) as never,
      revert: { label: "revert", permissionAtom: allowed },
      confirm: { label: "confirm", permissionAtom: allowed },
      docsSearch: { label: "docsSearch", permissionAtom: allowed },
    } as never,
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { label: "revert" | "confirm" | "docsSearch" }) =>
    state[command.label]) as never,
}));

import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { toastManager } from "../../components/ui/toast";
import { AskMtalkButton } from "./AskMtalkButton";
import { MtalkBigQueryHistory } from "./BigQueryHistory";
import { useMtalkAppPaletteGroups } from "./palette";
import { MtalkRecentChanges } from "./RecentChanges";

const reserved = (environmentId: EnvironmentId) => ({
  id: MTALK_APP_PROJECT_ID,
  environmentId,
  title: "Your mTalk App",
  workspaceRoot: `/${environmentId}/.mtalk/app`,
});
const code = {
  id: ProjectId.make("code"),
  environmentId: mac,
  title: "code",
  workspaceRoot: "/code",
};
const diff = {
  scope: "serverSettings" as const,
  path: "enableAssistantStreaming",
  before: false,
  after: true,
  beforeExists: true,
  afterExists: true,
};

function setup(projects = [code, reserved(mac)]) {
  vi.clearAllMocks();
  state.scope = {
    scope: { kind: "environment" },
    environment: { environmentId: mac, label: "Studio" },
    environments: [],
  };
  state.canOperate = true;
  state.canWrite = true;
  state.connected = true;
  state.waiting = false;
  state.acted = new Set();
  state.revert.mockImplementation(async () => ({ _tag: "Success" }));
  state.confirm.mockImplementation(async () => ({ _tag: "Success" }));
  state.projects = projects;
  state.changes = [];
  state.pending = [];
  state.docs = [];
  state.threads = [];
  state.docsSearch.mockImplementation(async () => ({
    _tag: "Success",
    value: { matches: state.docs },
  }));
}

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
  actor: "client:abc",
  appliedAt: "2026-12-08T00:00:00.000Z",
  revertedAt: null,
  ...overrides,
});

// Tests load no CSS, so Base UI's fixed outside-press layer covers the unstyled popup; a DOM
// click reaches the button the way a stacked popup lets a pointer reach it in the app.
async function clickInDialog(name: string) {
  const button = page.getByRole("dialog").getByRole("button", { name, exact: true });
  await expect.element(button).toBeVisible();
  await act(() => (button.element() as HTMLElement).click());
}

function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function PaletteProbe({ query }: { query: string }) {
  const items = useMtalkAppPaletteGroups(query).flatMap((group) => group.items);
  return (
    <ul>
      {items.map((item) => (
        <li key={item.value}>
          <button type="button" onClick={() => void (item as CommandPaletteActionItem).run()}>
            {item.title}
          </button>
        </li>
      ))}
    </ul>
  );
}

function SidebarProbe() {
  return (
    <ul>
      {useSidebarProjectGroups().map((group) => (
        <li key={group.projectKey}>{group.displayName}</li>
      ))}
    </ul>
  );
}

describe("Sidebar project list", () => {
  const thread = (archivedAt: string | null) => ({
    id: "t1",
    environmentId: mac,
    projectId: MTALK_APP_PROJECT_ID,
    archivedAt,
    title: "Settings chat",
    lineage: { rootThreadId: "t1", parentThreadId: null, relationshipToParent: null },
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    latestUserMessageAt: null,
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
  });

  it("leaves Your mTalk App out until it has an open thread", async () => {
    setup();
    state.threads = [thread("2026-12-08T01:00:00.000Z")];
    await using screen = await render(<SidebarProbe />);
    expect([...screen.container.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
      "code",
    ]);
  });

  it("lists Your mTalk App while one of its threads is open", async () => {
    setup();
    state.threads = [thread(null)];
    await using screen = await render(<SidebarProbe />);
    await expect.element(screen.getByText("Your mTalk App")).toBeVisible();
  });
});

describe("Ask mTalk", () => {
  it("starts a Settings chat in Your mTalk App on the settings' machine", async () => {
    setup();
    await using screen = await render(<AskMtalkButton />);
    await userEvent.click(screen.getByRole("button", { name: "Ask mTalk" }));
    expect(state.create).toHaveBeenCalledWith(
      { environmentId: mac, projectId: MTALK_APP_PROJECT_ID },
      undefined,
    );
  });

  it("stays on a chosen machine that is offline instead of using another", async () => {
    setup([code, reserved(mac), reserved(laptop)]);
    state.scope = {
      scope: { kind: "environment" },
      environment: null,
      environments: [{ environmentId: laptop, label: "Laptop" }],
    };
    await using screen = await render(<AskMtalkButton />);
    const button = screen.getByRole("button", { name: "Ask mTalk" });
    await expect.element(button).toBeDisabled();
    await expect.element(button).toHaveAttribute("title", "Laptop is offline");
    await userEvent.click(button, { force: true });
    expect(state.create).not.toHaveBeenCalled();
  });

  it("is absent while the chosen machine is gone, instead of using the primary", async () => {
    setup([code, reserved(mac)]);
    state.scope = { scope: { kind: "unavailable" }, environment: null, environments: [] };
    await using screen = await render(<AskMtalkButton />);
    await expect.element(screen.getByRole("button", { name: "Ask mTalk" })).not.toBeInTheDocument();
    expect(state.create).not.toHaveBeenCalled();
  });

  it("is absent on a machine whose server has no Your mTalk App", async () => {
    setup([code]);
    await using screen = await render(<AskMtalkButton />);
    await expect.element(screen.getByRole("button", { name: "Ask mTalk" })).not.toBeInTheDocument();
  });
});

describe("Command palette", () => {
  it("offers a new Settings chat and starts it in the reserved project", async () => {
    setup();
    await using screen = await render(<PaletteProbe query="" />);
    await userEvent.click(screen.getByRole("button", { name: "Ask mTalk: new Settings chat" }));
    expect(state.create).toHaveBeenCalledWith({
      environmentId: mac,
      projectId: MTALK_APP_PROJECT_ID,
    });
  });

  it("names each machine when several have Your mTalk App, primary first", async () => {
    setup([reserved(laptop), reserved(mac)]);
    await using screen = await render(<PaletteProbe query="ask mtalk" />);
    const buttons = screen.container.querySelectorAll("button");
    expect([...buttons].map((button) => button.textContent)).toEqual([
      "Ask mTalk on Studio",
      "Ask mTalk on Laptop",
    ]);
  });

  it("matches every word of the query", async () => {
    setup([reserved(laptop), reserved(mac)]);
    await using screen = await render(<PaletteProbe query="ask studio" />);
    const buttons = screen.container.querySelectorAll("button");
    expect([...buttons].map((button) => button.textContent)).toEqual(["Ask mTalk on Studio"]);
  });

  it("drops the entry when the query does not match", async () => {
    setup();
    await using screen = await render(<PaletteProbe query="zebra" />);
    expect(screen.container.querySelectorAll("button")).toHaveLength(0);
  });
});

describe("Recent changes", () => {
  it("shows before and after with Undo, and undoes that change", async () => {
    setup();
    state.changes = [
      {
        changeId: "c2",
        diff: { ...diff, path: "defaultThreadEnvMode", before: "local", after: "worktree" },
        tier: "tier1",
        actor: "thread-1",
        appliedAt: "2026-12-08T00:00:00.000Z",
        revertedAt: null,
      },
      {
        changeId: "c1",
        diff,
        tier: "tier1",
        actor: "client:abc",
        appliedAt: "2026-12-08T00:00:00.000Z",
        revertedAt: "2026-12-08T00:00:00.000Z",
      },
    ];
    await using screen = await render(<MtalkRecentChanges environmentId={mac} />);
    await expect.element(screen.getByText("serverSettings.defaultThreadEnvMode")).toBeVisible();
    await expect.element(screen.getByText("local → worktree")).toBeVisible();
    await expect.element(screen.getByText(/^Agent thread ·/)).toBeVisible();
    await expect.element(screen.getByText("Undone")).toBeVisible();
    const undo = screen.getByRole("button", { name: "Undo" });
    expect(screen.container.querySelectorAll("button")).toHaveLength(2);
    await userEvent.click(undo);
    expect(state.revert).toHaveBeenCalledWith({ environmentId: mac, input: { changeId: "c2" } });
  });

  it("approves a pending change with its confirmation token after the review", async () => {
    setup();
    state.pending = [
      {
        pendingId: "p1",
        confirmationToken: "token-1",
        diff: { ...diff, scope: "mcpServers", path: "github", beforeExists: false },
        actor: "thread-1",
        expiresAt: "2026-12-08T00:15:00.000Z",
      },
    ];
    await using screen = await render(<MtalkRecentChanges environmentId={mac} />);
    await expect.element(screen.getByText("Waiting for approval")).toBeVisible();
    await expect.element(screen.getByText("unset → true")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText(/can run code on Studio\./)).toBeVisible();
    expect(state.confirm).not.toHaveBeenCalled();
    await clickInDialog("Approve");
    expect(state.confirm).toHaveBeenCalledWith({
      environmentId: mac,
      input: { pendingId: "p1", confirmationToken: "token-1" },
    });
  });

  it("shows the whole new value of a long change before Approve can apply it", async () => {
    setup();
    state.pending = [
      {
        pendingId: "p1",
        confirmationToken: "token-1",
        diff: longDiff,
        actor: "thread-1",
        expiresAt: "2026-12-08T00:15:00.000Z",
      },
    ];
    await using screen = await render(<MtalkRecentChanges environmentId={mac} />);
    // Both one-line summaries stop before the servers differ.
    expect(screen.container.textContent).not.toContain("SECOND-SERVER");
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText(/github-new-SECOND-SERVER\.json/)).toBeVisible();
    await expect.element(dialog.getByText(/github-old\.json/)).toBeVisible();
    expect(state.confirm).not.toHaveBeenCalled();
    await clickInDialog("Cancel");
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(state.confirm).not.toHaveBeenCalled();
  });

  it("reviews a tier-2 Undo with the value it restores", async () => {
    setup();
    state.changes = [change("c1", { tier: "tier2", diff: longDiff })];
    await using screen = await render(<MtalkRecentChanges environmentId={mac} />);
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("After undo")).toBeVisible();
    await expect.element(dialog.getByText(/github-old\.json/)).toBeVisible();
    expect(state.revert).not.toHaveBeenCalled();
    await clickInDialog("Undo change");
    expect(state.revert).toHaveBeenCalledWith({ environmentId: mac, input: { changeId: "c1" } });
  });

  it("lets any cut-short row show its full values", async () => {
    setup();
    state.changes = [change("c1", { diff: longDiff })];
    await using screen = await render(<MtalkRecentChanges environmentId={mac} />);
    await userEvent.click(screen.getByRole("button", { name: "Show full values" }));
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText(/github-new-SECOND-SERVER\.json/)).toBeVisible();
    await expect.element(dialog.getByRole("button", { name: "Undo" })).not.toBeInTheDocument();
  });

  it("keeps the row busy until the command and its refetch settle", async () => {
    setup();
    state.changes = [change("c1"), change("c2")];
    const pendingRevert = deferred<{ _tag: "Success" }>();
    state.revert.mockImplementationOnce(() => pendingRevert.promise);
    await using screen = await render(<MtalkRecentChanges environmentId={mac} />);
    const undoButtons = () =>
      [...screen.container.querySelectorAll("button")].filter((button) =>
        button.textContent?.endsWith("Undo"),
      );
    await userEvent.click(screen.getByRole("button", { name: "Undo" }).first());
    await vi.waitFor(() =>
      expect(undoButtons().map((button) => button.disabled)).toEqual([true, true]),
    );
    expect(undoButtons()[0]!.querySelector('[role="status"]')).not.toBeNull();
    pendingRevert.resolve({ _tag: "Success" });
    await vi.waitFor(() =>
      expect(undoButtons().map((button) => button.disabled)).toEqual([false, false]),
    );
  });

  it("keeps a done row's button off until the list shows it, and lets Refresh recover while stalled", async () => {
    setup();
    state.changes = [change("c1"), change("c2")];
    state.acted = new Set(["c1"]);
    state.waiting = true;
    await using screen = await render(<MtalkRecentChanges environmentId={mac} />);
    await expect
      .element(screen.getByText("Done. Refresh if the list has not updated yet."))
      .toBeVisible();
    const undo = screen.getByRole("button", { name: "Undo" });
    await expect.element(undo.first()).toBeDisabled();
    await expect.element(undo.last()).toBeEnabled();
    await expect
      .element(screen.getByRole("button", { name: "Refresh recent changes" }))
      .toBeEnabled();
  });

  it("turns the review's confirm button off when the machine disconnects", async () => {
    setup();
    state.changes = [change("c1", { tier: "tier2", diff: longDiff })];
    await using screen = await render(<MtalkRecentChanges environmentId={mac} />);
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    const confirm = page.getByRole("dialog").getByRole("button", { name: "Undo change" });
    await expect.element(confirm).toBeEnabled();
    state.connected = false;
    await screen.rerender(<MtalkRecentChanges environmentId={mac} />);
    await expect.element(confirm).toBeDisabled();
    await act(() => (confirm.element() as HTMLElement).click());
    expect(state.revert).not.toHaveBeenCalled();
  });

  it("reports a refused Undo", async () => {
    setup();
    state.changes = [change("c1")];
    const { AsyncResult } = await import("effect/reactivity");
    const Cause = await import("effect/Cause");
    state.revert.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail({ message: "Config changed since this change." })) as never,
    );
    const add = vi.spyOn(toastManager, "add");
    await using screen = await render(<MtalkRecentChanges environmentId={mac} />);
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    await vi.waitFor(() =>
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Could not undo the change",
          description: "Config changed since this change.",
        }),
      ),
    );
    add.mockRestore();
  });

  it("disables Undo and Approve without settings write access", async () => {
    setup();
    state.canWrite = false;
    state.changes = [change("c1")];
    state.pending = [
      {
        pendingId: "p1",
        confirmationToken: "token-1",
        diff,
        actor: "thread-1",
        expiresAt: "2026-12-08T00:15:00.000Z",
      },
    ];
    await using screen = await render(<MtalkRecentChanges environmentId={mac} />);
    await expect.element(screen.getByRole("button", { name: "Undo" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
  });

  it("shows 20 changes, then more on request", async () => {
    setup();
    state.changes = Array.from({ length: 25 }, (_, index) => change(`c${index}`));
    await using screen = await render(<MtalkRecentChanges environmentId={mac} />);
    await expect.element(screen.getByRole("button", { name: "Show more" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Undo" }).all()).toHaveLength(20);
    await userEvent.click(screen.getByRole("button", { name: "Show more" }));
    await expect.element(screen.getByRole("button", { name: "Show more" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Undo" }).all()).toHaveLength(25);
  });

  it("reaches every retained change past the latest 50", async () => {
    setup();
    state.changes = Array.from({ length: 60 }, (_, index) => change(`c${index}`));
    await using screen = await render(<MtalkRecentChanges environmentId={mac} />);
    const showMore = screen.getByRole("button", { name: "Show more" });
    await userEvent.click(showMore);
    await userEvent.click(showMore);
    await expect.element(showMore).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Undo" }).all()).toHaveLength(60);
  });

  it("says when the 200 retained changes it shows are not all", async () => {
    setup();
    state.changes = Array.from({ length: 250 }, (_, index) => change(`c${index}`));
    await using screen = await render(<MtalkRecentChanges environmentId={mac} />);
    const showMore = screen.getByRole("button", { name: "Show more" });
    for (let page = 0; page < 9; page++) await userEvent.click(showMore);
    await expect.element(screen.getByText("Showing the latest 200 changes.")).toBeVisible();
    await expect.element(showMore).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Undo" }).all()).toHaveLength(200);
  });

  it("names the machine when several are connected", async () => {
    setup();
    await using screen = await render(
      <MtalkRecentChanges environmentId={mac} machineLabel="Studio" />,
    );
    await expect.element(screen.getByText("Recent changes on Studio")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Refresh recent changes" }))
      .toBeVisible();
  });

  it("explains the list while it is empty", async () => {
    setup();
    await using screen = await render(<MtalkRecentChanges environmentId={mac} />);
    await expect
      .element(screen.getByText(/Changes made by a Settings chat or the mtalk CLI/))
      .toBeVisible();
  });

  it("stays hidden for a machine without Your mTalk App", async () => {
    setup([code]);
    await using screen = await render(<MtalkRecentChanges environmentId={mac} />);
    expect(screen.container.textContent).toBe("");
  });
});

describe("BigQuery history helper", () => {
  it("reads the bundled guide from this machine's server and hides it again", async () => {
    setup();
    // Like the bundled guide, one line per heading or paragraph.
    state.docs = [
      { path: "docs/settings-chat.md", text: "Settings chat guide mentions BigQuery." },
      {
        path: "docs/bigquery-history.md",
        text: "# Optional BigQuery history setup\nmTalk sends no telemetry.\nCreate a dataset.",
      },
    ];
    await using screen = await render(<MtalkBigQueryHistory environmentId={mac} />);
    await expect.element(screen.getByText(/mTalk never contacts BigQuery/)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Show setup steps" }));
    expect(state.docsSearch).toHaveBeenCalledWith({
      environmentId: mac,
      input: { query: "bigquery" },
    });
    const heading = screen.getByText("Optional BigQuery history setup", { exact: true });
    await expect.element(heading).toBeVisible();
    await expect
      .element(screen.getByText("mTalk sends no telemetry.", { exact: true }))
      .toBeVisible();
    await expect.element(screen.getByText("Create a dataset.", { exact: true })).toBeVisible();
    expect(screen.container.textContent).not.toContain("#");
    await userEvent.click(screen.getByRole("button", { name: "Hide setup steps" }));
    await expect
      .element(screen.getByText("Optional BigQuery history setup"))
      .not.toBeInTheDocument();
  });

  it("says this machine's mTalk lacks the guide, not that the request failed", async () => {
    setup();
    await using screen = await render(<MtalkBigQueryHistory environmentId={mac} />);
    await userEvent.click(screen.getByRole("button", { name: "Show setup steps" }));
    await expect.element(screen.getByText(/does not include the setup guide yet/)).toBeVisible();
    await expect
      .element(screen.getByText(/Could not read the setup guide/))
      .not.toBeInTheDocument();
  });

  it("tells a failed request apart from a missing guide, and clears it on retry", async () => {
    setup();
    const { AsyncResult } = await import("effect/reactivity");
    const Cause = await import("effect/Cause");
    state.docsSearch.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail({ message: "socket closed" })) as never,
    );
    await using screen = await render(<MtalkBigQueryHistory environmentId={mac} />);
    await userEvent.click(screen.getByRole("button", { name: "Show setup steps" }));
    await expect.element(screen.getByText(/Could not read the setup guide/)).toBeVisible();
    await expect
      .element(screen.getByText(/does not include the setup guide/))
      .not.toBeInTheDocument();
    state.docs = [{ path: "docs/bigquery-history.md", text: "Steps" }];
    await userEvent.click(screen.getByRole("button", { name: "Show setup steps" }));
    await expect.element(screen.getByText("Steps")).toBeVisible();
    await expect
      .element(screen.getByText(/Could not read the setup guide/))
      .not.toBeInTheDocument();
  });

  it("stays readable without permission to start a thread, minus Ask mTalk", async () => {
    setup();
    state.canOperate = false;
    await using screen = await render(<MtalkBigQueryHistory environmentId={mac} />);
    await expect.element(screen.getByRole("button", { name: "Show setup steps" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Ask mTalk" })).not.toBeInTheDocument();
  });

  it("names the machine when several are connected", async () => {
    setup();
    await using screen = await render(
      <MtalkBigQueryHistory environmentId={mac} machineLabel="Studio" />,
    );
    await expect.element(screen.getByText("History warehouse on Studio (optional)")).toBeVisible();
  });

  it("asks mTalk with a prompt that points at the bundled guide", async () => {
    setup();
    await using screen = await render(<MtalkBigQueryHistory environmentId={mac} />);
    await userEvent.click(screen.getByRole("button", { name: "Ask mTalk" }));
    expect(state.create).toHaveBeenCalledWith(
      { environmentId: mac, projectId: MTALK_APP_PROJECT_ID },
      { prompt: expect.stringContaining("docs/bigquery-history.md") },
    );
  });
});
