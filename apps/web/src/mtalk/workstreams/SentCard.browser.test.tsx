import "~/index.css";
import { expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId, RunId, type OrchestrationV2RunStatus } from "@t3tools/contracts";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import { workstreamSendFromToolItem } from "@t3tools/shared/toolOutput";
import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { WorkstreamSentCard, WorkstreamReceiptCard } from "./SentCard";
import { WorkstreamThreadOpenContext } from "./chatContext";
const mock = vi.hoisted(() => ({
  shell: null as import("@t3tools/client-runtime/state/shell").EnvironmentThreadShell | null,
}));
vi.mock("../../state/entities", () => ({
  useQuietThreadShell: () => mock.shell,
  useQuietThreadProjection: () => null,
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => {
    throw new Error("Sent cards must never poll delivery RPCs");
  },
}));

it("renders the tool refusal and follows the delivered target's live shell without polling", async () => {
  const environmentId = EnvironmentId.make("local"),
    threadId = ThreadId.make("member");
  const fixture = makeThreadFixture({ environmentId, id: threadId, title: "Member" });
  const sent = {
    environmentId,
    threadId,
    text: "  Exact\nwords  ",
    forwardId: "receipt",
    status: "refused" as const,
    reason: "That thread is settled.",
  };
  const parsed = workstreamSendFromToolItem({
    toolName: "mtalk_workstream_forward",
    output: {
      content: [
        { type: "text", text: JSON.stringify({ status: sent.status, workstreamSend: sent }) },
      ],
    },
  })!;
  mock.shell = fixture;
  await using screen = await render(<WorkstreamSentCard sent={parsed} />);
  await expect.element(screen.getByText("Couldn't send: That thread is settled.")).toBeVisible();
  await expect.element(screen.getByText("Sent as you wrote it")).toBeVisible();
  expect(screen.container.textContent).toContain(sent.text);
  for (const [status, label] of [
    ["queued", "Queued"],
    ["running", "Working"],
    ["completed", "Finished"],
    ["failed", "Failed"],
  ] as const) {
    mock.shell = presentThreadShell(environmentId, {
      ...fixture.source,
      status: status as OrchestrationV2RunStatus,
      latestRunId: RunId.make("run"),
    });
    await screen.rerender(<WorkstreamSentCard sent={{ ...sent, status: "delivered" }} />);
    await expect.element(screen.getByText(label, { exact: true })).toBeVisible();
  }
});
it("shows a refusal without a destination outside a thread timeline", async () => {
  mock.shell = null;
  await using screen = await render(
    <WorkstreamReceiptCard
      receipt={{
        name: "Sign-in",
        status: "refused",
        sendId: "refused",
        auto: true,
        text: "Try again",
        attachmentCount: 1,
        why: "No route.",
        createdAt: "2026-12-01T00:00:00Z",
      }}
      dismiss={() => {}}
    />,
  );
  await expect.element(screen.getByText("Couldn't send: No route.")).toBeVisible();
  expect(screen.getByText("Open").query()).toBeNull();
});

it("opens a started member beside the lead when its delivered tool result appears", async () => {
  const open = vi.fn();
  const sent = {
    environmentId: "local",
    threadId: "member",
    text: "task",
    forwardId: "start",
    started: true,
    status: "delivered" as const,
  };
  const card = (
    <WorkstreamThreadOpenContext value={open}>
      <WorkstreamSentCard sent={sent} />
    </WorkstreamThreadOpenContext>
  );
  await using screen = await render(card);
  expect(open).toHaveBeenCalledExactlyOnceWith({ environmentId: "local", threadId: "member" });
  await screen.rerender(card);
  expect(open).toHaveBeenCalledOnce();
});
