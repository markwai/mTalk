import {
  EnvironmentId,
  MTALK_APP_PROJECT_ID,
  ProjectId,
  type MtalkConfigChange,
  type MtalkPendingChange,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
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
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: ((environments: ReadonlyArray<{ environmentId: EnvironmentId }>) =>
    new Set(environments.map((environment) => environment.environmentId))) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => mac,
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
  useSettingsScope: (() => ({ environment: { environmentId: mac } })) as never,
}));
// The server answers these; each test sets what it says.
vi.mock(import("./state"), async () => {
  const { Atom: AtomModule, AsyncResult: Result } = await import("effect/reactivity");
  const allowed = AtomModule.make(true);
  return {
    mtalkAppEnvironment: {
      changes: (() =>
        AtomModule.make(() =>
          Result.success({ changes: state.changes, pending: state.pending }),
        )) as never,
      revert: { label: "revert", permissionAtom: () => allowed },
      confirm: { label: "confirm", permissionAtom: () => allowed },
      docsSearch: { label: "docsSearch", permissionAtom: () => allowed },
    } as never,
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { label: "revert" | "confirm" | "docsSearch" }) =>
    state[command.label]) as never,
}));

import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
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
    await expect.element(screen.getByText(/^Settings chat ·/)).toBeVisible();
    await expect.element(screen.getByText("Undone")).toBeVisible();
    const undo = screen.getByRole("button", { name: "Undo" });
    expect(screen.container.querySelectorAll("button")).toHaveLength(1);
    await userEvent.click(undo);
    expect(state.revert).toHaveBeenCalledWith({ environmentId: mac, input: { changeId: "c2" } });
  });

  it("approves a pending change with its confirmation token", async () => {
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
    expect(state.confirm).toHaveBeenCalledWith({
      environmentId: mac,
      input: { pendingId: "p1", confirmationToken: "token-1" },
    });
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
    state.docs = [
      { path: "docs/settings-chat.md", text: "Settings chat guide mentions BigQuery." },
      { path: "docs/bigquery-history.md", text: "# Optional BigQuery history setup" },
    ];
    await using screen = await render(<MtalkBigQueryHistory environmentId={mac} />);
    await expect.element(screen.getByText(/mTalk never contacts BigQuery/)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Show setup steps" }));
    expect(state.docsSearch).toHaveBeenCalledWith({
      environmentId: mac,
      input: { query: "bigquery" },
    });
    await expect.element(screen.getByText("# Optional BigQuery history setup")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Hide setup steps" }));
    await expect
      .element(screen.getByText("# Optional BigQuery history setup"))
      .not.toBeInTheDocument();
  });

  it("tells an older server apart from a missing guide", async () => {
    setup();
    await using screen = await render(<MtalkBigQueryHistory environmentId={mac} />);
    await userEvent.click(screen.getByRole("button", { name: "Show setup steps" }));
    await expect.element(screen.getByText(/does not include the setup guide yet/)).toBeVisible();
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
