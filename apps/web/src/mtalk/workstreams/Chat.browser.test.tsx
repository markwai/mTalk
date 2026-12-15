import { clearWorkstreamDraftAssignment, useWorkstreamDrafts } from "./actionState";
import { PendingDraftTags } from "./PendingDraftTags";
import { DraftId, restoreFailedDraftThread, useComposerDraftStore } from "../../composerDraftStore";
import { dictionary } from "./dictionary";
import "~/index.css";
import { useState } from "react";
import { createPortal } from "react-dom";
import { it, expect, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { threadKey } from "@t3tools/client-runtime/mtalk/workstreams";
import { act, render } from "../../../test/render";
import { WorkstreamChatLayout } from "./ChatLayout";
import { useWorkstreamThreadOpen } from "./chatContext";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { SelectionBar, WorkstreamSelect } from "./SelectBar";
import { OrganizeDialog } from "./OrganizeDialog";
import { makeThreadFixture } from "../../test-fixtures";
import { workstreamThread } from "./model";
import { ScrollToEndButton } from "../../components/chat/TimelineOverlays";
const mock = vi.hoisted(() => ({
  data: {} as ReturnType<typeof import("./hooks").useWorkstreams>,
  move: vi.fn(),
}));
vi.mock("./NewThread", () => ({ NewWorkstreamThread: () => null }));
vi.mock("./hooks", () => ({ useWorkstreams: () => mock.data }));
vi.mock("./operations", () => ({ useWorkstreamMoves: () => mock.move }));
vi.mock("./Chrome", () => ({ useWorkstreamNavigation: () => async () => {} }));
vi.mock("../../state/environments", () => ({
  useConnectedEnvironmentIds: () => [EnvironmentId.make("machine"), EnvironmentId.make("remote")],
}));
vi.mock("../../state/session", () => ({
  useEnvironmentsWithScope: () =>
    new Set([EnvironmentId.make("machine"), EnvironmentId.make("remote")]),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async () => ({ _tag: "Success" }),
}));
vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => async () => ({ _tag: "Success" }),
}));
vi.mock("./availability", () => ({
  useWorkstreamAvailability: () => ({ canOperate: true, label: "Machine", reason: null }),
}));
const ref = { environmentId: EnvironmentId.make("machine"), threadId: ThreadId.make("member") };
function OpenMember() {
  const open = useWorkstreamThreadOpen();
  return <button onClick={() => open?.(ref)}>Open member</button>;
}
function Layout({
  savedMember = false,
  portal = false,
  scrollable = false,
  fleetHeader,
}: {
  savedMember?: boolean;
  portal?: boolean;
  scrollable?: boolean;
  fleetHeader?: import("react").ReactNode;
}) {
  const [tabs, setTabs] = useState<readonly (typeof ref)[]>(savedMember ? [ref] : []);
  const [selected, select] = useState("overview");
  const [timeline, setTimeline] = useState<HTMLDivElement | null>(null);
  return (
    <div className="flex h-[700px] w-full flex-col">
      <WorkstreamChatLayout
        openLead={() => {}}
        fleetHeader={fleetHeader}
        chat={
          <div className="relative flex min-h-0 flex-1 flex-col">
            <div
              ref={setTimeline}
              data-workspace-area="conversation"
              className="min-h-0 flex-1 overflow-auto"
            >
              {scrollable ? <div className="h-[1000px]" /> : null}
              Lead history
            </div>
            {scrollable ? (
              <ScrollToEndButton
                bottom={100}
                summary={null}
                onScrollToEnd={() => timeline?.scrollTo({ top: timeline.scrollHeight })}
              />
            ) : null}
            <div data-chat-composer-overlay="true" className="absolute inset-x-0 bottom-0 h-24">
              Lead chat
              <textarea aria-label="Lead message" />
              <OpenMember />
            </div>
          </div>
        }
        overview={
          <div>
            Goal and lanes
            <textarea aria-label="Overview notes" />
            {portal
              ? createPortal(
                  <div role="dialog" aria-label="Thread dialog">
                    <textarea aria-label="Dialog message" />
                  </div>,
                  document.body,
                )
              : null}
          </div>
        }
        tabs={tabs.map((t) => ({ ...t, title: "Member" }))}
        selected={selected}
        select={select}
        open={(t) => {
          setTabs([t]);
          select(threadKey(t));
        }}
        close={() => {
          setTabs([]);
          select("overview");
        }}
        renderThread={() => (
          <div>
            Member chat
            <textarea aria-label="Member message" />
          </div>
        )}
      />
    </div>
  );
}
it("keeps Overview above the dock and opens members in a second column", async () => {
  await page.viewport(1440, 900);
  await using screen = await render(<Layout portal />);
  const main = screen.container.querySelector("main")!;
  const dock = screen.container.querySelector<HTMLElement>("[data-workstream-dock]")!;
  await expect.element(screen.getByRole("textbox", { name: "Lead message" })).toBeVisible();
  await expect.element(screen.getByText("Goal and lanes")).toBeVisible();
  expect(main.getBoundingClientRect().width).toBeGreaterThan(1300);
  expect(dock.dataset.workstreamDock).toBe("bar");
  await screen.getByRole("button", { name: "Open member" }).click();
  await expect
    .element(screen.getByRole("tab", { name: "Member", exact: true }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(screen.getByRole("textbox", { name: "Member message" })).toBeVisible();
  await expect.element(screen.getByText("Goal and lanes")).toBeVisible();
  expect(main.getBoundingClientRect().width).toBeLessThan(900);
  for (const label of ["Member message", "Overview notes", "Dialog message"]) {
    const field = page.getByRole("textbox", { name: label });
    await field.click();
    field.element().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await expect.element(page.elementLocator(dock)).toHaveAttribute("data-workstream-dock", "bar");
    await expect.element(field).toHaveFocus();
    await expect.element(screen.getByRole("textbox", { name: "Member message" })).toBeVisible();
  }
  await screen.getByRole("button", { name: "Close Member", exact: true }).click();
  expect(main.getBoundingClientRect().width).toBeGreaterThan(1300);
  expect(screen.container.querySelector('[role="tab"]')).toBeNull();
});
it("pins the dock on a narrow page and returns from a member", async () => {
  await page.viewport(430, 900);
  await using screen = await render(<Layout savedMember />);
  await expect.element(screen.getByText("Goal and lanes")).toBeVisible();
  await expect.element(screen.getByLabelText("Member message")).not.toBeVisible();
  await expect.element(screen.getByRole("textbox", { name: "Lead message" })).toBeVisible();
  await screen.getByRole("textbox", { name: "Lead message" }).fill("Keep my draft");
  const dock = screen.container.querySelector<HTMLElement>("[data-workstream-dock]")!;
  await screen.getByRole("button", { name: "Open member" }).click();
  await expect.element(screen.getByRole("textbox", { name: "Member message" })).toBeVisible();
  const member = screen.getByLabelText("Member message");
  await member.click();
  member.element().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await expect.element(member).not.toBeVisible();
  await expect.element(page.elementLocator(dock)).toHaveAttribute("data-workstream-dock", "bar");
  await expect.element(screen.getByRole("textbox", { name: "Lead message" })).not.toHaveFocus();
  await screen.getByRole("button", { name: "Open member" }).click();
  await screen.getByRole("button", { name: "Back to workstream" }).click();
  await expect.element(screen.getByRole("button", { name: "Open member" })).toBeVisible();
  await expect.element(screen.getByText("Goal and lanes")).toBeVisible();
});
it("resizes the dock without remounting the unsent composer", async () => {
  await using screen = await render(<Layout />);
  const input = screen.getByRole("textbox", { name: "Lead message" });
  await input.fill("Unsent draft");
  const overlay = screen.container.querySelector<HTMLElement>(
    '[data-chat-composer-overlay="true"]',
  )!;
  overlay.style.height = "180px";
  await vi.waitFor(() => expect(overlay.parentElement!.getBoundingClientRect().height).toBe(180));
  await screen.rerender(<Layout />);
  await expect.element(input).toHaveValue("Unsent draft");
  await expect
    .element(screen.getByRole("button", { name: "Open thread", exact: true }))
    .toBeVisible();
  expect(screen.container.textContent).not.toContain("Expand history");
});
it("shows the Select bar and Done ends the selection", async () => {
  const done = vi.fn();
  const move = vi.fn();
  await using screen = await render(<SelectionBar count={2} onDone={done} onMove={move} />);
  await expect.element(screen.getByRole("toolbar", { name: "Thread selection" })).toBeVisible();
  await screen.getByRole("button", { name: "Move to workstream…" }).click();
  expect(move).toHaveBeenCalledOnce();
  await screen.getByRole("button", { name: "Done" }).click();
  expect(done).toHaveBeenCalledOnce();
});
it("moves only checked eligible threads and explains disabled rows and the source workstream", async () => {
  const shell = makeThreadFixture({ ...ref, id: ref.threadId, title: "Movable" });
  const thread = {
    ...workstreamThread(shell, [], [], [], 0, new Set(), [shell]),
    tags: ["ws:Source"],
    automaticEligible: true,
  };
  const scheduled = {
    ...thread,
    threadId: ThreadId.make("scheduled"),
    title: "Scheduled member",
    scheduled: true,
  };
  mock.data = {
    threads: [thread, scheduled],
    shells: [shell],
    workstreams: [],
    machineStatuses: new Map(),
    organizer: ref.environmentId,
  } as unknown as typeof mock.data;
  mock.move.mockReset().mockResolvedValue([]);
  await using _screen = await render(
    <OrganizeDialog threads={[thread, scheduled]} close={() => {}} />,
  );
  await expect.element(page.getByText("Scheduled member", { exact: false })).toBeVisible();
  const checks = page.getByRole("checkbox");
  await expect.element(checks.nth(1)).toBeDisabled();
  await page.getByRole("textbox", { name: "Workstream name" }).fill("Destination");
  await expect.element(page.getByText("Workstreams losing threads: Source")).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  expect(mock.move).toHaveBeenCalledWith([thread], "Destination");
});

it("creates a workstream from a single selected settled import without touching the rest", async () => {
  const shell = makeThreadFixture({ ...ref, id: ref.threadId, title: "Imported sign-in" });
  const imported = {
    ...workstreamThread(shell, [], [], [], 0, new Set(), [shell]),
    automaticEligible: true,
    settledAt: "2023-01-02T00:00:00Z",
  };
  const other = { ...imported, title: "Other", threadId: ThreadId.make("other") };
  mock.data = {
    threads: [imported, other],
    shells: [shell],
    workstreams: [],
    machineStatuses: new Map(),
    organizer: ref.environmentId,
  } as unknown as typeof mock.data;
  mock.move.mockReset().mockResolvedValueOnce([imported]).mockResolvedValue([]);
  await using _screen = await render(
    <OrganizeDialog creating threads={[imported, other]} close={() => {}} />,
  );
  await page.getByRole("searchbox", { name: "Search threads" }).fill("sign-in");
  await expect.element(page.getByRole("checkbox")).not.toBeChecked();
  await expect.element(page.getByText("Ungrouped · Settled")).toBeVisible();
  await page.getByRole("checkbox").click();
  await page.getByRole("textbox", { name: "Workstream name" }).fill("Fix sign-in");
  await page.getByRole("button", { name: "Create workstream", exact: true }).click();
  expect(mock.move).toHaveBeenCalledWith([imported], "Fix sign-in");
  await expect.element(page.getByText("Changed 0 of 1 threads. These failed:")).toBeVisible();
  await page.getByRole("button", { name: "Retry" }).click();
  expect(mock.move).toHaveBeenCalledTimes(2);
  expect(mock.move).toHaveBeenLastCalledWith([imported], "Fix sign-in");
});

it("keeps unavailable selections checked until reconnection or explicit removal", async () => {
  const shell = makeThreadFixture({ ...ref, id: ref.threadId, title: "Local task" });
  const local = {
    ...workstreamThread(shell, [], [], [], 0, new Set(), [shell]),
    automaticEligible: true,
  };
  const remote = { ...local, environmentId: EnvironmentId.make("remote"), title: "Remote task" };
  mock.data = {
    threads: [local, remote],
    shells: [shell],
    workstreams: [],
  } as unknown as typeof mock.data;
  mock.move.mockReset().mockResolvedValue([]);
  const dialog = (threads: (typeof local)[]) => (
    <OrganizeDialog creating threads={threads} close={() => {}} />
  );
  await using screen = await render(dialog([local, remote]));
  await page.getByRole("textbox", { name: "Workstream name" }).fill("Destination");
  await page.getByRole("checkbox", { name: /Local task/ }).click();
  await page.getByRole("checkbox", { name: /Remote task/ }).click();
  const create = page.getByRole("button", { name: "Create workstream", exact: true });
  await expect.element(create).toBeEnabled();
  await page.getByRole("searchbox").fill("Local");
  await screen.rerender(dialog([local]));
  await expect.element(create).toBeDisabled();
  const missing = page.getByRole("checkbox", { name: /Remote task.*Unavailable thread/ });
  await expect.element(missing).toBeChecked();
  await screen.rerender(dialog([]));
  await expect.element(create).toBeDisabled();
  await expect.element(page.getByText("Selected · 2")).toBeVisible();
  await screen.rerender(dialog([local, remote]));
  await expect.element(create).toBeEnabled();
  await screen.rerender(dialog([local]));
  await missing.click();
  await create.click();
  expect(mock.move).toHaveBeenCalledExactlyOnceWith([local], "Destination");
});

it("keeps a named draft through navigation and restore until its first send", async () => {
  const drafts = useComposerDraftStore.getState();
  const previous = useWorkstreamDrafts.getState();
  using stack = new DisposableStack();
  stack.defer(() => useComposerDraftStore.setState(drafts, true));
  stack.defer(() => useWorkstreamDrafts.setState(previous, true));
  mock.move.mockReset().mockResolvedValue([]);
  const id = DraftId.make("workstream-draft");
  const project = { environmentId: ref.environmentId, projectId: ProjectId.make("project") };
  drafts.setProjectDraftThreadId(project, id, { threadId: ref.threadId });
  useWorkstreamDrafts.setState({ assignments: dictionary({ [id]: { name: "Fix sign-in" } }) });
  await using screen = await render(<PendingDraftTags />, { router: `/draft/${id}` });
  await act(() => drafts.setPrompt(id, "Reproduce sign-in failure"));
  await act(() => screen.router!.navigate({ to: "/" }));
  expect(useWorkstreamDrafts.getState().assignments[id]?.name).toBe("Fix sign-in");
  await screen.unmount();
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  await useWorkstreamDrafts.persist.rehydrate();
  expect(drafts.getComposerDraft(id)?.prompt).toBe("Reproduce sign-in failure");
  expect(useWorkstreamDrafts.getState().assignments[id]?.name).toBe("Fix sign-in");
  await using _restored = await render(<PendingDraftTags />);
  const destination = { ...project, environmentId: EnvironmentId.make("other-machine") };
  await act(() => drafts.setDraftThreadContext(id, { projectRef: destination }));
  await act(() => drafts.markDraftThreadPromoting(id));
  const retryId = ThreadId.make("replacement-after-rejected-launch");
  await act(() => restoreFailedDraftThread(id, drafts.getDraftSession(id)!, retryId));
  await act(() => drafts.markDraftThreadPromoting(id));
  expect(mock.move).not.toHaveBeenCalled();
  await act(() => drafts.finalizePromotedDraftThread(id));
  expect(mock.move).toHaveBeenCalledExactlyOnceWith(
    [{ environmentId: destination.environmentId, threadId: retryId, tags: [] }],
    "Fix sign-in",
  );
  expect(useWorkstreamDrafts.getState().assignments[id]).toBeUndefined();
});

it("drops discarded and reused draft assignments without tagging unrelated threads", async () => {
  const drafts = useComposerDraftStore.getState();
  const previous = useWorkstreamDrafts.getState();
  using stack = new DisposableStack();
  stack.defer(() => useComposerDraftStore.setState(drafts, true));
  stack.defer(() => useWorkstreamDrafts.setState(previous, true));
  mock.move.mockReset().mockResolvedValue([]);
  const id = DraftId.make("discarded");
  const project = { environmentId: ref.environmentId, projectId: ProjectId.make("project") };
  const assign = () => {
    drafts.setProjectDraftThreadId(project, id, { threadId: ref.threadId });
    useWorkstreamDrafts.setState({ assignments: dictionary({ [id]: { name: "Old" } }) });
  };
  assign();
  await using _screen = await render(<PendingDraftTags />, { router: `/draft/${id}` });
  await act(() => drafts.clearDraftThread(id));
  expect(useWorkstreamDrafts.getState().assignments[id]).toBeUndefined();
  await act(assign);
  await act(() => clearWorkstreamDraftAssignment(id));
  await act(() => {
    drafts.markDraftThreadPromoting(id);
    drafts.finalizePromotedDraftThread(id);
  });
  expect(mock.move).not.toHaveBeenCalled();
});

it("registers one Escape listener only for the active Select bar", async () => {
  mock.data = { enabled: true, threads: [] } as unknown as typeof mock.data;
  const store = useThreadSelectionStore.getState();
  store.beginSelection();
  using listener = vi.spyOn(document, "addEventListener");
  await using screen = await render(
    <>
      <WorkstreamSelect control />
      <WorkstreamSelect />
    </>,
  );
  const escapeListeners = listener.mock.calls.filter(([event]) => event === "keydown");
  expect(escapeListeners).toHaveLength(1);
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await expect.poll(() => useThreadSelectionStore.getState().selecting).toBe(false);
  expect(screen.container.querySelector('[role="toolbar"]')).toBeNull();
  store.clearSelection();
});

it("blocks conflicting chat drafts before moving threads, then transfers the whole draft into an empty chat", async () => {
  const shell = makeThreadFixture({ ...ref, id: ref.threadId, title: "Member" });
  const thread = {
    ...workstreamThread(shell, [], [], [], 0, new Set(), [shell]),
    tags: ["ws:Source"],
    automaticEligible: true,
  };
  const before = useWorkstreamDrafts.getState();
  const composer = useComposerDraftStore.getState();
  const source = DraftId.make("draft-before-merge");
  const target = DraftId.make("draft-merge-target");
  using cleanup = new DisposableStack();
  cleanup.defer(() => useWorkstreamDrafts.setState(before));
  cleanup.defer(() => useComposerDraftStore.setState(composer));
  composer.setPrompt(source, "source text");
  composer.setPrompt(target, "target text");
  const pending = { key: "old", sendId: "one", text: "source text", attachmentCount: 0 };
  useWorkstreamDrafts.setState({
    chatDrafts: dictionary({ Source: source, Target: target }),
    sendTargets: dictionary({ Target: { type: "lead" as const } }),
    pendingSends: dictionary({ Source: pending, Target: null }),
  });
  mock.data = {
    threads: [thread],
    shells: [shell],
    workstreams: [
      { name: "Source", lead: null },
      { name: "Target", lead: null },
    ],
    machineStatuses: new Map(),
    organizer: null,
  } as unknown as typeof mock.data;
  mock.move.mockReset().mockResolvedValue([]);
  await using screen = await render(
    <OrganizeDialog threads={[thread]} rename="Source" close={() => {}} />,
  );
  await screen.getByRole("textbox", { name: "Workstream name" }).fill("Target");
  await screen.getByRole("button", { name: "Save", exact: true }).click();
  await screen.getByRole("button", { name: "Merge", exact: true }).click();
  expect(mock.move).not.toHaveBeenCalled();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Both workstreams have unsent messages. Send or clear one before merging.");
  expect(useWorkstreamDrafts.getState().chatDrafts.Source).toBe(source);
  expect(composer.getComposerDraft(target)?.prompt).toBe("target text");
  composer.setPrompt(target, "");
  await screen.getByRole("button", { name: "Merge", exact: true }).click();
  await expect.poll(() => useWorkstreamDrafts.getState().chatDrafts.Target).toBe(source);
  const next = useWorkstreamDrafts.getState();
  expect(next.chatDrafts.Source).toBeUndefined();
  expect(next.pendingSends.Target).toBe(pending);
  expect(next.sendTargets.Target).toBeUndefined();
  expect(composer.getComposerDraft(next.chatDrafts.Target!)?.prompt).toBe("source text");
});

it.each(["toString", "constructor"])(
  "rename preserves every persisted draft dictionary for the name %s",
  async (name) => {
    const shell = makeThreadFixture({ ...ref, id: ref.threadId, title: "Member" });
    const thread = {
      ...workstreamThread(shell, [], [], [], 0, new Set(), [shell]),
      tags: [`ws:${name}`],
      automaticEligible: true,
    };
    const previous = useWorkstreamDrafts.getState();
    using stack = new DisposableStack();
    stack.defer(() => useWorkstreamDrafts.setState(previous));
    useWorkstreamDrafts.setState({
      tabs: dictionary({ [name]: [ref] }),
      panel: dictionary({ [name]: "overview" }),
      chat: dictionary({ [name]: "  keep draft  " }),
      dismissedUpdates: dictionary({ [name]: ["dismissed"] }),
    });
    mock.data = {
      threads: [thread],
      shells: [shell],
      workstreams: [{ name, lead: null }],
      machineStatuses: new Map(),
      organizer: null,
    } as unknown as typeof mock.data;
    mock.move.mockReset().mockResolvedValue([]);
    await using screen = await render(
      <OrganizeDialog threads={[thread]} rename={name} close={() => {}} />,
    );
    await screen.getByRole("textbox", { name: "Workstream name" }).fill("Renamed");
    await screen.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(() => useWorkstreamDrafts.getState().chat.Renamed).toBe("  keep draft  ");
    const after = useWorkstreamDrafts.getState();
    for (const values of [after.tabs, after.panel, after.chat, after.dismissedUpdates]) {
      expect(Object.getPrototypeOf(values)).toBeNull();
      expect(values[name]).toBeUndefined();
    }
    expect(after.tabs.Renamed).toEqual([ref]);
    expect(after.dismissedUpdates.Renamed).toEqual(["dismissed"]);
  },
);

it("shows the upper-right fleet header on the overview, pads medium viewports clear of it, and hides it when narrow or when a member pane opens", async () => {
  await page.viewport(1300, 900);
  await using screen = await render(
    <Layout fleetHeader={<div data-thread-details-fleet-header>Account usage card</div>} />,
  );
  await expect.element(screen.getByText("Account usage card")).toBeVisible();
  const overview = screen.container.querySelector<HTMLElement>(
    '[aria-label="Workstream overview"]',
  )!;
  expect(Number.parseFloat(getComputedStyle(overview).paddingRight)).toBeGreaterThanOrEqual(280);
  await page.viewport(900, 900);
  await expect.element(screen.getByText("Account usage card")).not.toBeVisible();
  expect(Number.parseFloat(getComputedStyle(overview).paddingRight)).toBe(0);
  await page.viewport(1300, 900);
  await page.getByRole("button", { name: "Open member" }).click();
  await expect.element(screen.getByText("Member chat")).toBeVisible();
  expect(screen.container.querySelector("[data-thread-details-fleet-header]")).toBeNull();
  await page.getByRole("button", { name: "Close Member" }).click();
  await expect.element(screen.getByText("Account usage card")).toBeVisible();
});
