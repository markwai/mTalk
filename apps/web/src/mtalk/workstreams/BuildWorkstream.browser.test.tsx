import "~/index.css";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { threadKey } from "@t3tools/client-runtime/mtalk/workstreams";
import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { BuildWorkstream } from "./BuildWorkstream";
import { workstreamThread } from "./model";
import { commands, useWorkstreamState } from "./state";

const mock = vi.hoisted(() => ({
  data: {} as ReturnType<typeof import("./hooks").useWorkstreams>,
  projects: [] as unknown[],
  machines: [] as unknown[],
  move: vi.fn(),
  build: vi.fn(),
  snapshot: vi.fn(),
  send: vi.fn(),
}));
vi.mock("./hooks", async () => {
  const { useWorkstreamState } = await import("./state");
  return {
    useWorkstreams: () => ({
      ...mock.data,
      buildDraft: useWorkstreamState((s) => s.buildDraft),
    }),
  };
});
vi.mock("./operations", () => ({ useWorkstreamMoves: () => mock.move }));
vi.mock("../../state/entities", () => ({ useProjects: () => mock.projects }));
vi.mock("../../state/environments", () => ({
  useConnectedEnvironmentIds: () => mock.machines,
}));
vi.mock("../../state/session", () => ({
  useEnvironmentsWithScope: () => new Set(mock.machines),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === commands.build
      ? mock.build
      : command === commands.snapshot
        ? mock.snapshot
        : mock.send,
}));

const machine = EnvironmentId.make("machine");
const projectId = ProjectId.make("project");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt" };
const shell = {
  ...makeThreadFixture({
    environmentId: machine,
    id: ThreadId.make("member"),
    title: "Member",
    projectId,
  }),
  modelSelection,
};
const member = {
  ...workstreamThread(shell, [], [], [], 0, new Set(), [shell]),
  automaticEligible: true,
};
const ref = { environmentId: machine, threadId: member.threadId };
const sent = { _tag: "Success", value: { status: "sent", why: "" } };

const setup = () => {
  useWorkstreamState.setState({ buildDraft: null, goals: {}, briefs: {} });
  mock.machines = [machine];
  mock.data = {
    organizer: machine,
    organizerStatus: { state: "ready" },
    threads: [member],
    shells: [shell],
    workstreams: [],
    digests: [],
    briefs: {},
    goals: {},
    goalLines: new Map([[threadKey(ref), { ...ref, goal: "Fix the docs", covers: "c" }]]),
    environments: { presentationById: new Map() },
  } as unknown as typeof mock.data;
  mock.projects = [
    {
      environmentId: machine,
      id: projectId,
      title: "App",
      isScratch: false,
      defaultModelSelection: null,
    },
  ];
  mock.move.mockReset().mockResolvedValue([]);
  mock.snapshot.mockReset().mockResolvedValue({ _tag: "Success" });
  mock.send.mockReset().mockResolvedValue(sent);
  mock.build.mockReset();
};
const plan = (start: readonly { title: string; prompt: string }[]) => ({
  _tag: "Success",
  value: { plan: { name: "Docs", goal: "Ship the docs", threads: [ref], start } },
});
const ask = async () => {
  await page.getByRole("textbox", { name: "Describe the work" }).fill("Gather the docs work");
  await page.getByRole("button", { name: "Plan workstream" }).click();
};

it("retries a partly failed Create with the same send ids and keeps the plan frozen until then", async () => {
  setup();
  mock.build.mockResolvedValue(
    plan([
      { title: "Write the guide", prompt: "Write the guide." },
      { title: "Add an index", prompt: "Add the index." },
    ]),
  );
  mock.send.mockResolvedValueOnce(sent).mockResolvedValueOnce({ _tag: "Failure" });
  {
    await using _first = await render(<BuildWorkstream />);
    await ask();
    // Nothing moves or starts until the owner creates the plan.
    const create = page.getByRole("button", { name: "Create and start 2 threads" });
    await expect.element(create).toBeVisible();
    expect(mock.move).not.toHaveBeenCalled();
    expect(mock.snapshot).not.toHaveBeenCalled();
    expect(mock.send).not.toHaveBeenCalled();
    await create.click();
    await expect.element(page.getByRole("alert")).toBeVisible();
    // Threads may already run under this name, so the plan cannot be renamed or replaced, even
    // with the request still in the box.
    await expect.element(page.getByRole("textbox", { name: "Describe the work" })).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "Plan again" })).toBeDisabled();
    await expect.element(page.getByRole("textbox", { name: "Workstream name" })).toBeDisabled();
    await expect.element(page.getByRole("checkbox").first()).toBeDisabled();
  }
  // Leaving the page and coming back keeps the plan, why it stopped, its project and its send ids.
  await using _screen = await render(<BuildWorkstream />);
  await expect.element(page.getByRole("alert")).toBeVisible();
  await expect.element(page.getByRole("textbox", { name: "Workstream name" })).toBeDisabled();
  await page.getByRole("button", { name: "Create and start 2 threads" }).click();
  await expect.element(page.getByRole("button", { name: "Plan workstream" })).toBeVisible();
  const ids = mock.send.mock.calls.map(([call]) => call.input.sendId);
  expect(ids).toHaveLength(4);
  expect(new Set(ids).size).toBe(2);
  expect(ids.slice(2)).toEqual(ids.slice(0, 2));
  expect(mock.send.mock.calls[0]![0].input).toMatchObject({
    name: "Docs",
    target: { type: "new" },
    message: { text: "Write the guide." },
    projectId,
    modelSelection,
  });
  expect(mock.move).toHaveBeenCalledWith([member], "Docs");
});

it("keeps the plan's goal on the organizer when Create only gathers threads", async () => {
  setup();
  mock.build.mockResolvedValue(plan([]));
  await using _screen = await render(<BuildWorkstream />);
  await ask();
  await page.getByRole("button", { name: "Create workstream" }).click();
  await expect.element(page.getByRole("button", { name: "Plan workstream" })).toBeVisible();
  expect(mock.snapshot).toHaveBeenCalledTimes(1);
  expect(mock.snapshot.mock.calls[0]![0]).toMatchObject({
    environmentId: machine,
    input: { name: "Docs", goal: "Ship the docs", adoptGoal: true, members: [ref] },
  });
  expect(mock.send).not.toHaveBeenCalled();
  expect(useWorkstreamState.getState().goals).toEqual({ Docs: "Ship the docs" });
});

it("leaves a briefed workstream's goal to its brief, as the organizer does", async () => {
  setup();
  useWorkstreamState.setState({
    briefs: { Docs: { goal: "From the brief" } } as unknown as ReturnType<
      typeof useWorkstreamState.getState
    >["briefs"],
  });
  mock.build.mockResolvedValue(plan([]));
  await using _screen = await render(<BuildWorkstream />);
  await ask();
  await page.getByRole("button", { name: "Create workstream" }).click();
  await expect.element(page.getByRole("button", { name: "Plan workstream" })).toBeVisible();
  expect(useWorkstreamState.getState().goals).toEqual({});
});

it("shows the box only while the organizer can plan, and skips what the owner unticked", async () => {
  setup();
  mock.build.mockResolvedValue(
    plan([
      { title: "Write the guide", prompt: "Write the guide." },
      { title: "Add an index", prompt: "Add the index." },
    ]),
  );
  for (const hidden of [
    { organizer: null },
    { organizer: EnvironmentId.make("not-permitted") },
    { organizerStatus: { state: "paused" } },
  ]) {
    const ready = mock.data;
    mock.data = { ...ready, ...hidden } as typeof mock.data;
    await using screen = await render(<BuildWorkstream />);
    expect(screen.container.querySelector("textarea")).toBeNull();
    mock.data = ready;
  }
  await using _screen = await render(<BuildWorkstream />);
  await ask();
  // The gathered thread and the first new thread are unticked: only the second thread starts.
  await page.getByRole("checkbox").nth(0).click();
  await page.getByRole("checkbox").nth(1).click();
  await page.getByRole("button", { name: "Create and start 1 thread" }).click();
  await expect.element(page.getByRole("button", { name: "Plan workstream" })).toBeVisible();
  expect(mock.move).toHaveBeenCalledWith([], "Docs");
  expect(mock.send.mock.calls.map(([call]) => call.input.message.text)).toEqual(["Add the index."]);
});

it("says so and changes nothing when the organizer has no usable plan", async () => {
  setup();
  mock.build.mockResolvedValueOnce({ _tag: "Success", value: { plan: null } });
  mock.build.mockResolvedValueOnce({ _tag: "Failure" });
  await using _screen = await render(<BuildWorkstream />);
  for (const _ of [0, 1]) {
    await ask();
    await expect.element(page.getByRole("alert")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Plan workstream" })).toBeEnabled();
  }
  expect(mock.build).toHaveBeenCalledTimes(2);
  expect(useWorkstreamState.getState().buildDraft).toBeNull();
  expect(mock.move).not.toHaveBeenCalled();
  expect(mock.snapshot).not.toHaveBeenCalled();
});

it("does not start threads in a project whose model is unknown", async () => {
  setup();
  mock.build.mockResolvedValue(plan([{ title: "Write the guide", prompt: "Write the guide." }]));
  // The only thread there was not started by the owner, and the project has no default.
  mock.data = { ...mock.data, threads: [{ ...member, scheduled: true }] };
  await using _screen = await render(<BuildWorkstream />);
  await ask();
  await expect
    .element(page.getByText("No model is known for this project yet.", { exact: false }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Create and start 1 thread" }))
    .toBeDisabled();
});

it.each(["a Create that failed", "a Create that worked", "Discard"] as const)(
  "ignores a plan answer that arrives after %s",
  async (how) => {
    setup();
    const late = Promise.withResolvers<ReturnType<typeof plan>>();
    mock.build
      .mockResolvedValueOnce(plan([{ title: "Write the guide", prompt: "Write the guide." }]))
      .mockReturnValueOnce(late.promise);
    if (how === "a Create that failed") mock.send.mockResolvedValue({ _tag: "Failure" });
    {
      await using _first = await render(<BuildWorkstream />);
      await ask();
      await page.getByRole("button", { name: "Plan again" }).click();
    }
    // The second answer is still on its way when the owner comes back and settles the first plan.
    await using _screen = await render(<BuildWorkstream />);
    await page
      .getByRole("button", { name: how === "Discard" ? "Discard" : "Create and start 1 thread" })
      .click();
    await expect
      .poll(() => useWorkstreamState.getState().buildDraft?.state ?? "gone")
      .toBe(how === "a Create that failed" ? "failed" : "gone");
    const standing = useWorkstreamState.getState().buildDraft;
    late.resolve(plan([{ title: "Write it again", prompt: "Write the guide again." }]));
    await late.promise;
    await Promise.resolve();
    expect(useWorkstreamState.getState().buildDraft).toBe(standing);
  },
);

it("keeps the newer plan when an older answer arrives last", async () => {
  setup();
  const older = Promise.withResolvers<ReturnType<typeof plan>>();
  mock.build.mockReturnValueOnce(older.promise).mockResolvedValueOnce(plan([]));
  {
    await using _first = await render(<BuildWorkstream />);
    await ask();
  }
  await using _screen = await render(<BuildWorkstream />);
  await ask();
  await expect.element(page.getByRole("button", { name: "Create workstream" })).toBeVisible();
  const newer = useWorkstreamState.getState().buildDraft;
  older.resolve(plan([{ title: "Write the guide", prompt: "Write the guide." }]));
  await older.promise;
  await Promise.resolve();
  expect(useWorkstreamState.getState().buildDraft).toBe(newer);
});

it("saves the workstream on the machine that starts the threads, and holds the plan while it does", async () => {
  setup();
  const other = EnvironmentId.make("other");
  const away = {
    ...makeThreadFixture({ environmentId: other, id: ThreadId.make("away"), projectId }),
    modelSelection,
  };
  mock.machines = [machine, other];
  mock.projects = [{ ...(mock.projects[0] as object), environmentId: other }];
  mock.data = {
    ...mock.data,
    threads: [
      member,
      { ...workstreamThread(away, [], [], [], 0, new Set(), [away]), automaticEligible: true },
    ],
    shells: [shell, away],
  };
  mock.build.mockResolvedValue(plan([{ title: "Write the guide", prompt: "Write the guide." }]));
  const starting = Promise.withResolvers<typeof sent>();
  mock.send.mockReturnValue(starting.promise);
  {
    await using _first = await render(<BuildWorkstream />);
    await ask();
    await page.getByRole("button", { name: "Create and start 1 thread" }).click();
    await expect.poll(() => mock.send.mock.calls.length).toBe(1);
  }
  // The organizer keeps the goal; the other machine needs its own copy before it can start a thread.
  expect(
    mock.snapshot.mock.calls.map(([call]) => [call.environmentId, call.input.adoptGoal]),
  ).toEqual([
    [machine, true],
    [other, undefined],
  ]);
  expect(mock.send.mock.calls[0]![0].environmentId).toBe(other);
  // Create is still running when the owner comes back: the plan can be neither run again nor
  // thrown away under it.
  await using _screen = await render(<BuildWorkstream />);
  await expect.element(page.getByRole("button", { name: "Creating…" })).toBeDisabled();
  await expect.element(page.getByRole("button", { name: "Discard" })).toBeDisabled();
  starting.resolve(sent);
  await expect.element(page.getByRole("button", { name: "Plan workstream" })).toBeVisible();
});
