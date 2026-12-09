import { useWorkstreamDrafts } from "./actionState";
import { dictionary } from "./dictionary";
import "~/index.css";
import { useState } from "react";
import { createPortal } from "react-dom";
import { it, expect, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { threadKey } from "@t3tools/client-runtime/mtalk/workstreams";
import { render } from "../../../test/render";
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
vi.mock("./hooks", () => ({ useWorkstreams: () => mock.data }));
vi.mock("./operations", () => ({ useWorkstreamMoves: () => mock.move }));
vi.mock("./Chrome", () => ({ useWorkstreamNavigation: () => async () => {} }));
vi.mock("../../state/environments", () => ({
  useConnectedEnvironmentIds: () => [EnvironmentId.make("machine")],
}));
vi.mock("../../state/session", () => ({
  useEnvironmentsWithScope: () => new Set([EnvironmentId.make("machine")]),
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
  completionKey = null,
  sendVersion = 0,
  savedMember = false,
  portal = false,
  scrollable = false,
}: {
  completionKey?: string | null;
  sendVersion?: number;
  savedMember?: boolean;
  portal?: boolean;
  scrollable?: boolean;
}) {
  const [tabs, setTabs] = useState<readonly (typeof ref)[]>(savedMember ? [ref] : []);
  const [selected, select] = useState("overview");
  const [timeline, setTimeline] = useState<HTMLDivElement | null>(null);
  return (
    <div className="flex h-[700px] w-full flex-col">
      <WorkstreamChatLayout
        openLead={() => {}}
        completionKey={completionKey}
        sendVersion={sendVersion}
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
  await screen.getByRole("button", { name: "Expand history" }).click();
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
    await expect
      .element(page.elementLocator(dock))
      .toHaveAttribute("data-workstream-dock", "expanded");
    await expect.element(field).toHaveFocus();
    await expect.element(screen.getByRole("textbox", { name: "Member message" })).toBeVisible();
  }
  await screen.getByRole("button", { name: "Close Member", exact: true }).click();
  expect(main.getBoundingClientRect().width).toBeGreaterThan(1300);
  expect(screen.container.querySelector('[role="tab"]')).toBeNull();
});
it("pins the dock on a narrow page, expands history, and returns from a member", async () => {
  await page.viewport(430, 900);
  await using screen = await render(<Layout savedMember />);
  await expect.element(screen.getByText("Goal and lanes")).toBeVisible();
  await expect.element(screen.getByLabelText("Member message")).not.toBeVisible();
  await expect.element(screen.getByRole("textbox", { name: "Lead message" })).toBeVisible();
  await screen.getByRole("textbox", { name: "Lead message" }).fill("Keep my draft");
  await screen.getByRole("button", { name: "Expand history" }).click();
  const dock = screen.container.querySelector<HTMLElement>("[data-workstream-dock]")!;
  expect(dock.getBoundingClientRect().height).toBe(700);
  await expect.element(screen.getByText("Lead history")).toBeVisible();
  await screen.getByRole("button", { name: "Collapse history" }).click();
  await expect
    .element(screen.getByRole("textbox", { name: "Lead message" }))
    .toHaveValue("Keep my draft");
  await screen.getByRole("button", { name: "Expand history" }).click();
  await screen.getByRole("button", { name: "Open member" }).click();
  await expect.element(screen.getByRole("textbox", { name: "Member message" })).toBeVisible();
  const member = screen.getByLabelText("Member message");
  await member.click();
  member.element().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await expect.element(member).not.toBeVisible();
  await expect
    .element(page.elementLocator(dock))
    .toHaveAttribute("data-workstream-dock", "expanded");
  await expect.element(screen.getByRole("textbox", { name: "Lead message" })).not.toHaveFocus();
  await screen.getByRole("button", { name: "Collapse history" }).click();
  await screen.getByRole("button", { name: "Open member" }).click();
  await screen.getByRole("button", { name: "Back to workstream" }).click();
  await expect.element(screen.getByRole("button", { name: "Open member" })).toBeVisible();
  await expect.element(screen.getByText("Goal and lanes")).toBeVisible();
});
it("peeks after a lead turn, collapses on Escape or send, and preserves the composer", async () => {
  await page.viewport(1440, 900);
  await using screen = await render(<Layout completionKey="turn-0" />);
  const input = screen.container.querySelector<HTMLTextAreaElement>('[aria-label="Lead message"]')!;
  const overlay = screen.container.querySelector<HTMLElement>(
    '[data-chat-composer-overlay="true"]',
  )!;
  const dock = screen.container.querySelector<HTMLElement>("[data-workstream-dock]")!;
  await expect.element(page.elementLocator(dock)).toHaveAttribute("data-workstream-dock", "bar");
  await screen.getByRole("textbox", { name: "Lead message" }).fill("Unsent draft");
  overlay.style.height = "180px";
  await vi.waitFor(() => expect(overlay.parentElement!.getBoundingClientRect().height).toBe(180));
  await screen.rerender(<Layout />);
  await screen.rerender(<Layout completionKey="turn-1" />);
  await expect.element(page.elementLocator(dock)).toHaveAttribute("data-workstream-dock", "peek");
  expect(overlay.parentElement!.getBoundingClientRect().height).toBe(300);
  await expect.element(screen.getByText("Lead history")).toBeVisible();
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await expect.element(page.elementLocator(dock)).toHaveAttribute("data-workstream-dock", "bar");
  await screen.rerender(<Layout completionKey="turn-2" />);
  await expect.element(page.elementLocator(dock)).toHaveAttribute("data-workstream-dock", "peek");
  await screen.rerender(<Layout completionKey="turn-2" sendVersion={1} />);
  await expect.element(page.elementLocator(dock)).toHaveAttribute("data-workstream-dock", "bar");
  await screen.getByRole("button", { name: "Expand history" }).click();
  await screen.rerender(<Layout completionKey="turn-3" sendVersion={1} />);
  await expect
    .element(page.elementLocator(dock))
    .toHaveAttribute("data-workstream-dock", "expanded");
  await screen.rerender(<Layout completionKey="turn-3" sendVersion={2} />);
  await expect
    .element(page.elementLocator(dock))
    .toHaveAttribute("data-workstream-dock", "expanded");
  expect(screen.container.querySelector('[aria-label="Lead message"]')).toBe(input);
  await expect
    .element(screen.getByRole("textbox", { name: "Lead message" }))
    .toHaveValue("Unsent draft");
});
it.each(["hydration", "first send"])("peeks only for a new reply after %s", async (arrival) => {
  await using screen = await render(<Layout />);
  const dock = screen.container.querySelector<HTMLElement>("[data-workstream-dock]")!;
  const sendVersion = arrival === "first send" ? 1 : 0;
  if (arrival === "hydration") {
    await screen.rerender(<Layout completionKey="old-turn" />);
    await expect.element(page.elementLocator(dock)).toHaveAttribute("data-workstream-dock", "bar");
  }
  await screen.rerender(<Layout sendVersion={sendVersion} />);
  await expect.element(page.elementLocator(dock)).toHaveAttribute("data-workstream-dock", "bar");
  await screen.rerender(<Layout completionKey="new-turn" sendVersion={sendVersion} />);
  await expect.element(page.elementLocator(dock)).toHaveAttribute("data-workstream-dock", "peek");
});
it("shows the latest reply on an automatic peek and preserves manually expanded history", async () => {
  await page.viewport(1440, 900);
  await using screen = await render(<Layout completionKey="old-turn" scrollable />);
  const timeline = screen.container.querySelector<HTMLElement>(
    '[data-workspace-area="conversation"]',
  )!;
  await screen.getByRole("button", { name: "Expand history" }).click();
  timeline.scrollTop = 100;
  await screen.rerender(<Layout completionKey="middle-turn" scrollable />);
  expect(timeline.scrollTop).toBe(100);
  await screen.getByRole("button", { name: "Collapse history" }).click();
  await screen.rerender(<Layout completionKey="new-turn" scrollable />);
  await vi.waitFor(() =>
    expect(timeline.scrollTop).toBe(timeline.scrollHeight - timeline.clientHeight),
  );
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
