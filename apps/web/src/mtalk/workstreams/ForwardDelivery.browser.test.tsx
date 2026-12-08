import { it, expect, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId, MessageId } from "@t3tools/contracts";
import { render, fakeTimers, act } from "../../../test/render";
import { WorkstreamForwardDelivery } from "./ForwardDelivery";

const mock = vi.hoisted(() => ({
  ids: ["machine"],
  presentations: new Map(),
  shells: [],
  pending: vi.fn(),
  ack: vi.fn(),
  dispatch: vi.fn(),
  readProjection: vi.fn(),
}));
vi.mock("./state", () => ({
  commands: { forwards: "pending", forwardAck: "ack" },
  pendingProjectionRead: "projection",
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) =>
    command === "pending" ? mock.pending : command === "ack" ? mock.ack : mock.readProjection,
}));
vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => mock.dispatch,
}));
vi.mock("../../state/orchestration", () => ({
  orchestrationEnvironment: { v2: { dispatchCommand: "dispatch" } },
}));
vi.mock("../../state/entities", () => ({
  useQuietThreadShells: () => mock.shells,
  readThreadShell: () => ({
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
  }),
}));
vi.mock("../../state/environments", () => ({
  useConnectedEnvironmentIds: () => mock.ids,
  useEnvironments: () => ({ presentationById: mock.presentations }),
}));
vi.mock("../../state/session", () => ({ readEnvironmentScope: () => true }));
vi.mock("../../hooks/useSettings", () => ({ useClientSettings: () => false }));
vi.mock("./actionState", () => ({ useWorkstreamDrafts: { setState: vi.fn() } }));

it("keeps draining off-page with Workstreams off until a successful send is acknowledged", async () => {
  const forward = {
    id: "durable",
    environmentId: EnvironmentId.make("machine"),
    threadId: ThreadId.make("member"),
    leadThreadId: ThreadId.make("lead"),
    sourceMessageId: MessageId.make("source"),
    text: "Original",
    attachments: [],
  };
  let acknowledged = false;
  mock.pending
    .mockReset()
    .mockImplementation(async () => ({ _tag: "Success", value: acknowledged ? [] : [forward] }));
  mock.ack.mockReset().mockImplementation(async () => {
    if (mock.ack.mock.calls.length === 1) return { _tag: "Failure" };
    acknowledged = true;
    return { _tag: "Success" };
  });
  mock.dispatch.mockReset().mockResolvedValue({ _tag: "Success" });
  mock.readProjection.mockReset();
  // The initial effect schedules the retry, so its clock must already be controlled.
  using _timers = fakeTimers();
  await using _screen = await render(<WorkstreamForwardDelivery />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(mock.ack).toHaveBeenCalledTimes(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(mock.ack).toHaveBeenCalledTimes(2);
  expect(mock.dispatch).toHaveBeenCalledTimes(2);
  expect(mock.dispatch.mock.calls[0]?.[0].input.commandId).toBe(
    mock.dispatch.mock.calls[1]?.[0].input.commandId,
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(mock.ack).toHaveBeenCalledTimes(2);
  expect(mock.readProjection).not.toHaveBeenCalled();
});
