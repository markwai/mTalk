import "~/index.css";
import { useState } from "react";
import { it, expect, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { threadKey } from "@t3tools/client-runtime/mtalk/workstreams";
import { render } from "../../../test/render";
import { WorkstreamChatLayout } from "./ChatLayout";
import { useWorkstreamThreadOpen } from "./chatContext";
import { SelectionBar } from "./SelectBar";
import { OrganizeDialog } from "./OrganizeDialog";
import { makeThreadFixture } from "../../test-fixtures";
import { workstreamThread } from "./model";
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
function Layout() {
  const [tabs, setTabs] = useState<readonly (typeof ref)[]>([]);
  const [selected, select] = useState("overview");
  return (
    <div className="flex h-[700px] w-full flex-col">
      <WorkstreamChatLayout
        chat={
          <div>
            Lead chat
            <OpenMember />
          </div>
        }
        overview={<div>Goal and lanes</div>}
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
it("keeps the lead beside Overview and opens a member with its own composer", async () => {
  await page.viewport(1440, 900);
  await using screen = await render(<Layout />);
  await expect.element(screen.getByText("Lead chat", { exact: false })).toBeVisible();
  await expect.element(screen.getByText("Goal and lanes")).toBeVisible();
  await screen.getByRole("button", { name: "Open member" }).click();
  await expect
    .element(screen.getByRole("tab", { name: "Member", exact: true }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(screen.getByRole("textbox", { name: "Member message" })).toBeVisible();
  await screen.getByRole("tab", { name: "Overview", exact: true }).click();
  await expect.element(screen.getByText("Goal and lanes")).toBeVisible();
});
it("covers the lead on a narrow page and returns with Chat", async () => {
  await page.viewport(430, 900);
  await using screen = await render(<Layout />);
  await screen.getByRole("button", { name: "Open member" }).click();
  await expect.element(screen.getByRole("textbox", { name: "Member message" })).toBeVisible();
  await screen.getByRole("button", { name: "Chat", exact: true }).click();
  await expect.element(screen.getByRole("button", { name: "Open member" })).toBeVisible();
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
  await using screen = await render(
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
