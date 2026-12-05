import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ProjectId,
  ThreadHandoffError,
  type ThreadHandoffOption,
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
import { readThreadShell } from "~/state/entities";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  updateShellThread,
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
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    settings: { linkedEnvironmentsEnabled: true },
    capabilities: { peerLinks: true, threadMoveWithMessage: true },
  });
  using _names = answerRpc(WS_METHODS.peerLinksNames, () =>
    Effect.succeed({ links: [{ environmentId: BOX, label: "Box" }] }),
  );
  // The machines are asked once someone looks; asking fails until they answer again.
  let answering = false;
  using _options = answerRpc(WS_METHODS.threadHandoffOptions, () => {
    return !answering
      ? Effect.fail(new ThreadHandoffError({ reason: "failed", message: "Box stopped answering." }))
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
  await expect.element(page.getByText("Box stopped answering.")).toBeVisible();
  const retry = page.getByText("Retry", { exact: true });
  await expect.element(retry).toBeVisible();
  answering = true;
  // Playwright's locator does not reach into the select's popup list; the element does.
  (retry.element() as HTMLElement).click();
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
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    settings: { linkedEnvironmentsEnabled: true },
    capabilities: { peerLinks: true, threadMoveWithMessage: true },
  });
  using _machines = linkedMachines();
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  // The server took the message and lost the other machine's reply mid-import.
  using _start = answerRpc(
    WS_METHODS.threadHandoffStart,
    (input: { readonly message: { readonly messageId: string; readonly text: string } }) =>
      Effect.promise(async () => {
        await updateShellThread(thread.id, {
          handoff: {
            state: "departing",
            handoffId: "handoff-uncertain",
            environmentId: BOX,
            label: "Box",
            message: { ...input.message, attachments: [] } as never,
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

it("a queued move held by Stop resumes from the composer, and editing it brings the message back", async () => {
  const thread = threadWithHistory("thread-machine-queued", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    settings: { linkedEnvironmentsEnabled: true },
    capabilities: { peerLinks: true, threadMoveWithMessage: true },
  });
  using _machines = linkedMachines();
  const cancels: Array<unknown> = [];
  using _cancel = answerRpc(WS_METHODS.threadHandoffCancel, (input: never) => {
    cancels.push(input);
    return Effect.promise(() => updateShellThread(thread.id, { handoff: undefined }));
  });
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-queued.");
  await updateShellThread(thread.id, {
    handoff: {
      state: "pending",
      handoffId: "handoff-queued",
      environmentId: BOX,
      label: "Box",
      held: true,
      message: {
        messageId: "message-queued" as never,
        text: "Ultrathink:\nCarry on there",
        attachments: [],
      },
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

  // Editing takes it out of the queue and puts what the user wrote back in the composer.
  await row.getByRole("button", { name: "Edit queued message" }).click();
  await vi.waitFor(() => expect(cancels).toHaveLength(1));
  await expect.element(page.getByTestId("composer-editor")).toHaveTextContent("Carry on there");
  await expect.element(page.getByTestId("composer-editor")).not.toHaveTextContent("Ultrathink");
});
