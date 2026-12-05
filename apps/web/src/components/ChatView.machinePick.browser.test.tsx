import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  ChatAttachmentId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  THREAD_MOVE_MESSAGE_NOT_SENT_CODE,
  ThreadHandoffError,
  type ThreadHandoffOption,
  ThreadId,
  threadMoveUserMessageId,
  TurnItemId,
  WS_METHODS,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { useComposerDraftStore } from "~/composerDraftStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readThreadShell } from "~/state/entities";
import { environmentSession } from "~/state/session";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { environmentContextRecord } from "~/lib/composerContextRecords";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
  dispatchedCommands,
  emitThreadEvent,
  installFakeEnvironment,
  setThreadHandoff,
  threadWithHistory,
  threadWithQuestion,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const BOX = EnvironmentId.make("environment-box");
const box: ThreadHandoffOption = {
  environmentId: BOX,
  label: "Box",
  projectId: ProjectId.make("project-box"),
  reason: null,
  moveWithMessage: true,
};

// Every test serves the same config: the app's subscription to it outlives a test.
const MOVES = {
  acceptCommands: true,
  settings: { linkedEnvironmentsEnabled: true },
  capabilities: { peerLinks: true, threadMoveWithMessage: true },
  // Where a linked machine reaches this one, to link back on send.
  directEndpoints: [{ kind: "tailnet" as const, httpBaseUrl: "https://render.example.ts.net" }],
};

const linkedMachines = () => {
  const names = answerRpc(WS_METHODS.peerLinksNames, () =>
    Effect.succeed({ links: [{ environmentId: BOX, label: "Box" }] }),
  );
  const options = answerRpc(WS_METHODS.threadHandoffOptions, () =>
    Effect.succeed({ options: [box] }),
  );
  return {
    [Symbol.dispose]: () => {
      names[Symbol.dispose]();
      options[Symbol.dispose]();
    },
  };
};

const openThread = async (threadId: string, waitFor: string) => {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threadId}`] }),
  );
  await router.load();
  const app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(waitFor)).toBeVisible();
  return app;
};

// Its own file: the app's server config subscription outlives a test, and it must offer links.
it("a held machine pick moves the thread with the next message and keeps it when the move fails", async () => {
  const thread = threadWithHistory("thread-machine-pick", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _names = answerRpc(WS_METHODS.peerLinksNames, () =>
    Effect.succeed({ links: [{ environmentId: BOX, label: "Box" }] }),
  );
  // The machines are asked once someone looks; asking fails until they answer again.
  let answering = false;
  let endFirstAsk = () => {};
  const firstAsk = new Promise<void>((resolve) => (endFirstAsk = resolve));
  using _options = answerRpc(WS_METHODS.threadHandoffOptions, () => {
    return !answering
      ? Effect.promise(() => firstAsk).pipe(
          Effect.andThen(
            Effect.fail(
              new ThreadHandoffError({ reason: "failed", message: "Box stopped answering." }),
            ),
          ),
        )
      : Effect.succeed({
          options: [
            box,
            {
              ...box,
              environmentId: EnvironmentId.make("environment-vps"),
              label: "VPS",
              reason: "Not answering right now.",
            },
          ],
        });
  });
  const starts: Array<unknown> = [];
  using _start = answerRpc(WS_METHODS.threadHandoffStart, (input: never) => {
    starts.push(input);
    return Effect.fail(
      new ThreadHandoffError({ reason: "failed", message: "Box refused the bundle." }),
    );
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("Answer 0 for thread-machine-pick.")).toBeVisible();

  // A failed ask says why and offers to ask again; a machine that cannot take it says why.
  await page.getByRole("combobox", { name: "Run on" }).click();
  await expect.element(page.getByText("Asking linked machines…")).toBeVisible();
  endFirstAsk();
  await expect.element(page.getByText("Box stopped answering.")).toBeVisible();
  answering = true;
  await page.getByRole("option", { name: "Retry" }).click();
  await expect
    .element(page.getByRole("option", { name: /VPS/ }))
    .toHaveAttribute("aria-disabled", "true");
  await expect.element(page.getByText("Not answering right now.")).toBeVisible();
  await page.getByRole("option", { name: /Box/ }).click();
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Run the e2e suite there{Enter}");
  await vi.waitFor(() =>
    expect(starts).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        environmentId: BOX,
        projectId: box.projectId,
        message: expect.objectContaining({ text: "Run the e2e suite there" }),
      }),
    ]),
  );
  // The message moves the thread; it never starts a turn here.
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);

  // Nothing moved, so the message is back in the composer with the pick still set.
  await expect.element(page.getByText("Box refused the bundle.")).toBeVisible();
  await expect
    .element(page.getByTestId("composer-editor"))
    .toHaveTextContent("Run the e2e suite there");
  expect(
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, thread.id))
      ?.machinePick,
  ).toMatchObject({ environmentId: BOX });
});

it("a move whose outcome is uncertain keeps its message with the move, not in the composer", async () => {
  const thread = threadWithHistory("thread-machine-uncertain", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  // The server took the message and lost the other machine's reply mid-import.
  using _start = answerRpc(
    WS_METHODS.threadHandoffStart,
    (input: { readonly message: { readonly messageId: string; readonly text: string } }) =>
      Effect.promise(async () => {
        await setThreadHandoff(thread.id, {
          state: "departing",
          handoffId: "handoff-uncertain",
          environmentId: BOX,
          label: "Box",
          message: {
            ...input.message,
            messageId: MessageId.make(input.message.messageId),
            attachments: [],
          },
        });
        await vi.waitFor(() =>
          expect(readThreadShell(threadRef)?.handoff?.state).toBe("departing"),
        );
      }).pipe(
        Effect.andThen(
          Effect.fail(
            new ThreadHandoffError({
              reason: "failed",
              message: "The linked environment stopped answering.",
            }),
          ),
        ),
      ),
  );
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-uncertain.");
  useComposerDraftStore.getState().setMachinePick(threadRef, { environmentId: BOX, label: "Box" });
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Only once, please{Enter}");
  await expect.element(page.getByText("Moving to Box…")).toBeVisible();
  // Restoring it would let the user send it a second time.
  await expect.element(page.getByTestId("composer-editor")).not.toHaveTextContent("Only once");
  await expect
    .element(page.getByText("The linked environment stopped answering."))
    .not.toBeInTheDocument();
});

it("a move that fails while it is sent gives the message back once, from this send", async () => {
  const thread = threadWithHistory("thread-machine-fails-mid-send", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  // The server records the failure, with the message as it holds it, before the reply arrives.
  using _start = answerRpc(
    WS_METHODS.threadHandoffStart,
    (input: { readonly message: { readonly messageId: string; readonly text: string } }) =>
      Effect.promise(async () => {
        await setThreadHandoff(thread.id, {
          state: "failed",
          handoffId: "handoff-mid-send",
          environmentId: BOX,
          label: "Box",
          lastError: "Box refused the bundle.",
          message: {
            ...input.message,
            messageId: MessageId.make(input.message.messageId),
            attachments: [
              {
                type: "file",
                id: ChatAttachmentId.make("held-there"),
                name: "notes.txt",
                mimeType: "text/plain",
                sizeBytes: 5,
              },
            ],
          },
        });
        await vi.waitFor(() => expect(readThreadShell(threadRef)?.handoff?.state).toBe("failed"));
      }).pipe(
        Effect.andThen(
          Effect.fail(
            new ThreadHandoffError({ reason: "failed", message: "Box refused the bundle." }),
          ),
        ),
      ),
  );
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-fails-mid-send.");
  useComposerDraftStore.getState().setMachinePick(threadRef, { environmentId: BOX, label: "Box" });
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Ship it there{Enter}");
  await vi.waitFor(() =>
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)).toMatchObject({
      prompt: "Ship it there",
      returnedMoveId: "handoff-mid-send",
      machinePick: { environmentId: BOX },
    }),
  );
  // This send put back its own draft; the move's copy, whose file stayed there, did not follow.
  await expect.element(page.getByText("Box refused the bundle.").first()).toBeVisible();
  expect(document.body.textContent).not.toContain("Attach the files again");
});

it("a queued move held by Stop resumes from the composer, and editing it brings the message back", async () => {
  const thread = threadWithHistory("thread-machine-queued", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  const cancels: Array<unknown> = [];
  let answerCancel = () => {};
  const cancelAnswered = new Promise<void>((resolve) => (answerCancel = resolve));
  using _cancel = answerRpc(WS_METHODS.threadHandoffCancel, (input: never) => {
    cancels.push(input);
    return Effect.promise(() => cancelAnswered.then(() => setThreadHandoff(thread.id, undefined)));
  });
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-queued.");
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  // Another device queued it; this one holds no pick.
  await setThreadHandoff(thread.id, {
    state: "pending",
    handoffId: "handoff-queued",
    environmentId: BOX,
    label: "Box",
    projectId: box.projectId!,
    held: true,
    message: {
      messageId: MessageId.make("message-queued"),
      text: "Ultrathink:\nCarry on there",
      attachments: [],
    },
  });
  const row = page.getByRole("region", { name: "Queued message that moves this thread to Box" });
  await expect.element(row).toBeVisible();
  await expect.element(row.getByRole("button", { name: "Resume" })).toBeVisible();

  // Stop held it, so Resume releases it like any queued message, from the composer too.
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();
  await row.getByRole("button", { name: "Resume" }).click();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "queue.resume", threadId: thread.id }),
    ),
  );

  // Editing takes it out of the queue and puts what the user wrote back in the composer, after
  // a draft already there and one typed while the removal was on its way, and picks its machine.
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Also the docs");
  await row.getByRole("button", { name: "Edit queued message" }).click();
  await vi.waitFor(() =>
    expect(cancels).toEqual([{ threadId: thread.id, handoffId: "handoff-queued" }]),
  );
  await userEvent.keyboard(" and tests");
  answerCancel();
  await vi.waitFor(() =>
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)).toMatchObject({
      prompt: "Also the docs and tests\n\nCarry on there",
      machinePick: { environmentId: BOX, label: "Box", projectId: box.projectId },
    }),
  );
  await expect.element(page.getByTestId("composer-editor")).not.toHaveTextContent("Ultrathink");
});

const recordStarts = () => {
  const starts: Array<unknown> = [];
  const answer = answerRpc(WS_METHODS.threadHandoffStart, (input: never) => {
    starts.push(input);
    return Effect.void;
  });
  return { starts, [Symbol.dispose]: () => answer[Symbol.dispose]() };
};

const pickedMachine = (threadId: ThreadId) =>
  useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, threadId))
    ?.machinePick;

it("with a held pick, an answer to the agent's question still answers it here", async () => {
  const asking = threadWithQuestion("thread-machine-answer", "Which file should change?");
  const thread = {
    ...asking,
    items: asking.items.map((item) =>
      item.type === "user_input_request"
        ? {
            ...item,
            questions: item.questions.map((question) => ({ ...question, allowCustomAnswer: true })),
          }
        : item,
    ),
  };
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  using moves = recordStarts();
  await using _app = await openThread(thread.id, "Which file should change?");
  useComposerDraftStore.getState().setMachinePick(scopeThreadRef(ENVIRONMENT_ID, thread.id), {
    environmentId: BOX,
    label: "Box",
  });
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("The sidebar{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "runtime-request.respond", threadId: thread.id }),
    ),
  );
  expect(moves.starts).toEqual([]);
  expect(pickedMachine(thread.id)).toMatchObject({ environmentId: BOX });
});

it("with a held pick, saving a queued message's edit keeps it queued here", async () => {
  const history = threadWithHistory("thread-machine-queued-edit", 2);
  const queued = { ...history.runs[1]!, status: "queued" as const, completedAt: null };
  const thread = { ...history, runs: [history.runs[0]!, queued] };
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  using moves = recordStarts();
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-queued-edit.");
  useComposerDraftStore.getState().setMachinePick(scopeThreadRef(ENVIRONMENT_ID, thread.id), {
    environmentId: BOX,
    label: "Box",
  });
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();

  await page.getByRole("button", { name: "Edit queued message" }).click();
  await expect.element(page.getByRole("button", { name: "Update queued message" })).toBeVisible();
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}Only the docs{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "queued-run.edit", runId: queued.id, text: "Only the docs" }),
    ),
  );
  expect(moves.starts).toEqual([]);
  expect(pickedMachine(thread.id)).toMatchObject({ environmentId: BOX });
});

it("a pick that links on send waits for the machine's links and links nothing until it has them", async () => {
  const thread = threadWithHistory("thread-machine-link-unknown", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  using moves = recordStarts();
  const links: Array<unknown> = [];
  using _link = answerRpc(WS_METHODS.peerLinksLink, (input: never) => {
    links.push(input);
    return Effect.never;
  });
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-link-unknown.");
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  // Box's own links are never read here, so whether it already links back is unknown.
  useComposerDraftStore
    .getState()
    .setMachinePick(threadRef, { environmentId: BOX, label: "Box", linksOnSend: true });
  const machine = environmentContextRecord(BOX, "Box");
  useComposerDraftStore.getState().addEnvironmentContexts(threadRef, [machine]);
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Deploy from there{Enter}");
  await expect.element(page.getByText("Checking Box…")).toBeVisible();
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)).toMatchObject({
    prompt: expect.stringContaining("Deploy from there"),
    environmentContexts: [machine],
    machinePick: { environmentId: BOX, linksOnSend: true },
  });
  expect(links).toEqual([]);
  expect(moves.starts).toEqual([]);
});

it("removing a queued move keeps the pick and leaves the composer empty", async () => {
  const thread = threadWithHistory("thread-machine-remove", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  const cancels: Array<unknown> = [];
  let answerCancel = () => {};
  const cancelAnswered = new Promise<void>((resolve) => (answerCancel = resolve));
  using _cancel = answerRpc(WS_METHODS.threadHandoffCancel, (input: never) => {
    cancels.push(input);
    return Effect.promise(() => cancelAnswered);
  });
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-remove.");
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  useComposerDraftStore.getState().setMachinePick(threadRef, { environmentId: BOX, label: "Box" });
  await setThreadHandoff(thread.id, {
    state: "pending",
    handoffId: "handoff-remove",
    environmentId: BOX,
    label: "Box",
    message: {
      messageId: MessageId.make("message-remove"),
      text: "Carry on there",
      attachments: [],
    },
  });
  const row = page.getByRole("region", { name: "Queued message that moves this thread to Box" });
  const remove = row.getByRole("button", { name: "Remove queued message" });
  await remove.click();
  await vi.waitFor(() =>
    expect(cancels).toEqual([{ threadId: thread.id, handoffId: "handoff-remove" }]),
  );
  await expect.element(remove).toBeDisabled();
  answerCancel();
  // Settled once it takes clicks again: the message went with the move, not into the composer.
  await expect.element(remove).toBeEnabled();
  const draft = useComposerDraftStore.getState().getComposerDraft(threadRef);
  expect(draft?.prompt ?? "").toBe("");
  expect(draft?.machinePick).toMatchObject({ environmentId: BOX });

  await setThreadHandoff(thread.id, undefined);
  await expect.element(row).not.toBeInTheDocument();
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();
  await expect.element(page.getByTestId("composer-editor")).not.toHaveTextContent("Carry on");
});

it("a held pick that can no longer go says why and sends nothing", async () => {
  const thread = threadWithHistory("thread-machine-blocked", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  using moves = recordStarts();
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-blocked.");
  useComposerDraftStore.getState().setMachinePick(scopeThreadRef(ENVIRONMENT_ID, thread.id), {
    environmentId: BOX,
    label: "Box",
  });
  // Another move failed, and its notice is still open.
  await setThreadHandoff(thread.id, {
    state: "failed",
    handoffId: "handoff-other",
    environmentId: BOX,
    label: "Box",
    lastError: "Box refused the bundle.",
  });

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Try it there{Enter}");
  await expect
    .element(page.getByText("Dismiss the notice of the move that failed first."))
    .toBeVisible();

  // Another move waits, such as one an agent asked for and the user accepted.
  await setThreadHandoff(thread.id, {
    state: "pending",
    handoffId: "handoff-agent",
    environmentId: BOX,
    label: "Box",
    acceptedAt: "2026-01-01T00:00:00.000Z",
  });
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("A move to Box is already waiting.")).toBeVisible();
  expect(moves.starts).toEqual([]);
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);
  await expect.element(page.getByTestId("composer-editor")).toHaveTextContent("Try it there");
});

it("a start that answers with a failed move gives the whole draft back and marks the move returned", async () => {
  const thread = threadWithHistory("thread-machine-start-failed", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  // The move failed before the start answered, so the start answers with the failed move.
  using _start = answerRpc(
    WS_METHODS.threadHandoffStart,
    (input: { readonly message: { readonly messageId: string; readonly text: string } }) =>
      Effect.promise(async () => {
        const failed = {
          state: "failed" as const,
          handoffId: "handoff-start-failed",
          environmentId: BOX,
          label: "Box",
          lastError: "Background subagents are still working in this thread.",
          message: {
            ...input.message,
            messageId: MessageId.make(input.message.messageId),
            attachments: [],
          },
        };
        await setThreadHandoff(thread.id, failed);
        return failed;
      }),
  );
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-start-failed.");
  useComposerDraftStore.getState().setMachinePick(threadRef, { environmentId: BOX, label: "Box" });
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Wrap it up there{Enter}");
  await vi.waitFor(() =>
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)).toMatchObject({
      prompt: "Wrap it up there",
      returnedMoveId: "handoff-start-failed",
      machinePick: { environmentId: BOX },
    }),
  );
});

it("a start that fails while the server holds its message leaves the message with the move", async () => {
  const thread = threadWithHistory("thread-machine-error-first", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  // The server queued the move with the message, and its reply is lost before the shell says so.
  using _start = answerRpc(
    WS_METHODS.threadHandoffStart,
    (input: { readonly message: { readonly messageId: string; readonly text: string } }) =>
      Effect.promise(() =>
        setThreadHandoff(
          thread.id,
          {
            state: "pending",
            handoffId: "handoff-error-first",
            environmentId: BOX,
            label: "Box",
            message: {
              ...input.message,
              messageId: MessageId.make(input.message.messageId),
              attachments: [],
            },
          },
          { deliver: false },
        ),
      ).pipe(
        Effect.andThen(
          Effect.fail(
            new ThreadHandoffError({
              reason: "failed",
              message: "The connection dropped.",
            }),
          ),
        ),
      ),
  );
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-error-first.");
  useComposerDraftStore.getState().setMachinePick(threadRef, { environmentId: BOX, label: "Box" });
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Just once{Enter}");
  await vi.waitFor(() =>
    expect(
      dispatchedCommands().length >= 0 && readThreadShell(threadRef)?.handoff?.state,
    ).toBeUndefined(),
  );
  // The shell has not caught up, yet the message stays with the move: sending it again here
  // would send it twice.
  await expect.element(page.getByText("The connection dropped.")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("composer-editor")).not.toHaveTextContent("Just once");
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt ?? "").toBe("");
});

it("a failed move's message comes back on a device that did not send it, beside its draft", async () => {
  const thread = threadWithHistory("thread-machine-follow", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-follow.");
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("My own draft");
  await setThreadHandoff(thread.id, {
    state: "failed",
    handoffId: "handoff-follow",
    environmentId: BOX,
    label: "Box",
    lastError: "Box refused the bundle.",
    projectId: box.projectId!,
    message: {
      messageId: MessageId.make("message-follow"),
      text: "Run it there",
      attachments: [
        {
          type: "file",
          id: ChatAttachmentId.make("held-there"),
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 5,
        },
      ],
    },
  });
  await vi.waitFor(() =>
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)).toMatchObject({
      prompt: "My own draft\n\nRun it there",
      returnedMoveId: "handoff-follow",
      machinePick: { environmentId: BOX, label: "Box", projectId: box.projectId },
    }),
  );
  await expect.element(page.getByText("Attach the files again")).toBeVisible();

  // Once the thread no longer holds the message, the draft forgets which move it came from.
  await setThreadHandoff(thread.id, {
    state: "failed",
    handoffId: "handoff-follow",
    environmentId: BOX,
    label: "Box",
    lastError: "Box refused the bundle.",
  });
  await vi.waitFor(() =>
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.returnedMoveId).toBe(
      undefined,
    ),
  );
  expect(pickedMachine(thread.id)).toMatchObject({ environmentId: BOX });

  // The thread moved from elsewhere: this device's pick goes.
  await setThreadHandoff(thread.id, {
    state: "departed",
    handoffId: "handoff-follow-2",
    environmentId: BOX,
    label: "Box",
    threadId: thread.id,
  });
  await vi.waitFor(() => expect(pickedMachine(thread.id)).toBeUndefined());
});

it("Keep it here and picking this machine both clear the pick", async () => {
  const thread = threadWithHistory("thread-machine-keep", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-keep.");
  useComposerDraftStore.getState().setMachinePick(threadRef, { environmentId: BOX, label: "Box" });
  await page.getByRole("button", { name: "Keep it here" }).click();
  await vi.waitFor(() => expect(pickedMachine(thread.id)).toBeUndefined());
  await expect
    .element(page.getByText("Moves to another machine on next send"))
    .not.toBeInTheDocument();

  useComposerDraftStore.getState().setMachinePick(threadRef, { environmentId: BOX, label: "Box" });
  await page.getByRole("combobox", { name: "Run on" }).click();
  await page.getByRole("option", { name: "Render scenarios" }).click();
  await vi.waitFor(() => expect(pickedMachine(thread.id)).toBeUndefined());
});

it("with a held pick, a chip of a thread here goes only to a machine that links back", async () => {
  const thread = threadWithHistory("thread-machine-chips", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  using moves = recordStarts();
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-chips.");
  useComposerDraftStore
    .getState()
    .addThreadContexts(threadRef, [
      threadContextRecord(
        scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("thread-other")),
        "Other work",
      ),
    ]);
  // Box reads only the machines it links to, and it does not link to this one.
  useComposerDraftStore.getState().setMachinePick(threadRef, { environmentId: BOX, label: "Box" });
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Compare with it{Enter}");
  await expect.element(page.getByText("Attached thread is on another machine")).toBeVisible();
  await expect.element(page.getByText("Checking Box…")).not.toBeInTheDocument();

  // Linking on send links Box back to this machine, so it can read the thread.
  useComposerDraftStore
    .getState()
    .setMachinePick(threadRef, { environmentId: BOX, label: "Box", linksOnSend: true });
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Checking Box…")).toBeVisible();
  expect(moves.starts).toEqual([]);
});

it("the queued move offers Edit and Remove only to who may move the thread, and Resume only to who may run it", async () => {
  const thread = threadWithHistory("thread-machine-queued-viewer", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  const fakeFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const response = await fakeFetch(input, init);
    if (
      new URL(input instanceof Request ? input.url : String(input), window.location.href)
        .pathname !== "/api/auth/session"
    ) {
      return response;
    }
    const session = await response.json();
    return Response.json({
      ...session,
      scopes: session.scopes.filter((scope: string) => scope !== AuthOrchestrationOperateScope),
    });
  };
  using _session = { [Symbol.dispose]: () => (globalThis.fetch = fakeFetch) };
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-queued-viewer.");
  refreshSession();
  await setThreadHandoff(thread.id, {
    state: "pending",
    handoffId: "handoff-viewer",
    environmentId: BOX,
    label: "Box",
    held: true,
    message: {
      messageId: MessageId.make("message-viewer"),
      text: "Carry on there",
      attachments: [],
    },
  });
  const row = page.getByRole("region", { name: "Queued message that moves this thread to Box" });
  await expect.element(row).toBeVisible();
  await expect.element(row.getByText("Carry on there")).toBeVisible();
  for (const name of ["Resume", "Edit queued message", "Remove queued message"]) {
    await expect.element(row.getByRole("button", { name })).not.toBeInTheDocument();
  }
});

it("the draft's permission mode is set on the thread before its message moves it", async () => {
  const thread = threadWithHistory("thread-machine-mode", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  const commandsAtStart: Array<ReadonlyArray<string>> = [];
  using _start = answerRpc(WS_METHODS.threadHandoffStart, () => {
    commandsAtStart.push(dispatchedCommands().map((command) => command.type));
    return Effect.void;
  });
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-mode.");
  refreshSession();
  const drafts = useComposerDraftStore.getState();
  drafts.setMachinePick(threadRef, { environmentId: BOX, label: "Box" });
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();
  drafts.setRuntimeMode(threadRef, "approval-required");
  await vi.waitFor(() =>
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.runtimeMode).toBe(
      "approval-required",
    ),
  );
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Ask before editing there{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "thread.runtime-mode.set",
        threadId: thread.id,
        runtimeMode: "approval-required",
      }),
    ),
  );
  // The mode is the thread's before the move starts, so it moves with it.
  await vi.waitFor(() => expect(commandsAtStart).toHaveLength(1));
  expect(commandsAtStart[0]).toContain("thread.runtime-mode.set");
});

/** A thread the move reached whose message could not start there, as the import records it. */
const notSentThread = (name: string) => {
  const thread = { ...threadWithHistory(name, 1), runs: [] };
  const messageId = threadMoveUserMessageId(thread.id);
  const at = thread.items[0]!.updatedAt;
  const item = {
    threadId: thread.id,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    status: "failed" as const,
  };
  const deliver = async () => {
    await emitThreadEvent(thread.id, {
      type: "message.updated",
      payload: {
        createdBy: "user",
        creationSource: "mcp",
        id: messageId,
        threadId: thread.id,
        runId: null,
        nodeId: null,
        role: "user",
        text: "Run the e2e suite there",
        attachments: [],
        streaming: false,
        createdAt: at,
        updatedAt: at,
      },
    });
    // The message's own row, failed, as the import writes it before the error.
    await emitThreadEvent(thread.id, {
      type: "turn-item.updated",
      payload: {
        ...item,
        id: TurnItemId.make(`${name}:message`),
        ordinal: 10,
        createdBy: "user",
        creationSource: "mcp",
        type: "user_message",
        messageId,
        inputIntent: "turn_start",
        text: "Run the e2e suite there",
        attachments: [],
      },
    });
    await emitThreadEvent(thread.id, {
      type: "turn-item.updated",
      payload: {
        ...item,
        id: TurnItemId.make(`${name}:not-sent`),
        ordinal: 11,
        type: "error",
        failure: {
          class: "validation_error",
          message: "Not sent: GPT-5.4 is not available here.",
          code: THREAD_MOVE_MESSAGE_NOT_SENT_CODE,
          retryable: true,
        },
      },
    });
  };
  return { thread, deliver };
};

// The session's grants are kept between renders; ask for them again.
const refreshSession = () =>
  appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));

it("Send again sends the moved message with the composer's model, given the right to start turns", async () => {
  // Without the right to start turns, there is no Send again.
  {
    const { thread, deliver } = notSentThread("thread-machine-resend-denied");
    using _environment = installFakeEnvironment([thread], MOVES);
    const fakeFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const response = await fakeFetch(input, init);
      if (
        new URL(input instanceof Request ? input.url : String(input), window.location.href)
          .pathname !== "/api/auth/session"
      ) {
        return response;
      }
      const session = await response.json();
      return Response.json({
        ...session,
        scopes: session.scopes.filter((scope: string) => scope !== AuthOrchestrationOperateScope),
      });
    };
    using _session = { [Symbol.dispose]: () => (globalThis.fetch = fakeFetch) };
    await using _app = await openThread(thread.id, "Answer 0 for thread-machine-resend-denied.");
    refreshSession();
    await deliver();
    await expect.element(page.getByText(/GPT-5.4 is not available here/)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Send again" })).not.toBeInTheDocument();
  }

  const { thread, deliver } = notSentThread("thread-machine-resend");
  using _environment = installFakeEnvironment([thread], MOVES);
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-resend.");
  refreshSession();
  await deliver();
  // The thread's model is the one that failed; the user picked another in the composer.
  const picked = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
  useComposerDraftStore
    .getState()
    .setModelSelection(scopeThreadRef(ENVIRONMENT_ID, thread.id), picked, { explicit: true });
  await page.getByRole("button", { name: "Send again" }).click();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: thread.id,
        text: "Run the e2e suite there",
        modelSelection: expect.objectContaining({ model: "gpt-5.5" }),
      }),
    ),
  );
});
