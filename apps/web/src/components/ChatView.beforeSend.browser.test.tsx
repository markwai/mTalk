import "~/index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
import ChatView from "~/components/ChatView";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { BackgroundThreadContext } from "~/components/chat/backgroundThread";
import { ComposerHandleContext } from "~/composerHandleContext";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

it("click submit in an embedded ChatView awaits beforeSend without form navigation or duplicate Enter", async () => {
  await page.viewport(1280, 900);
  const thread = threadWithHistory("embedded-before-send", 1);
  const host = threadWithHistory("before-send-host", 1);
  using _environment = installFakeEnvironment([host, thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${host.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false }); // AppRoot owns the router.
  await expect.element(page.getByText(`Answer 0 for ${host.id}.`)).toBeVisible();
  let release = (_ok: boolean) => {};
  const gate = new Promise<boolean>((resolve) => {
    release = resolve;
  });
  const beforeSend = vi.fn(() => gate);
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await using embedded = await render(
    <AppAtomRegistryProvider>
      <div data-side-chat-pane className="fixed inset-0 z-50 flex flex-col bg-background">
        <BackgroundThreadContext value>
          <ComposerHandleContext value={null}>
            <ChatView
              environmentId={ENVIRONMENT_ID}
              threadId={thread.id}
              routeKind="server"
              embedded={{ hostRef: ref, openToolDiff: () => {}, runShellCommand: () => {} }}
              beforeSend={beforeSend}
            />
          </ComposerHandleContext>
        </BackgroundThreadContext>
      </div>
    </AppAtomRegistryProvider>,
    { router: "/workstreams/test" },
  );
  const editor = embedded.getByTestId("composer-editor");
  await editor.click();
  await userEvent.keyboard("Original task");
  const submit = embedded.getByRole("button", { name: "Submit message" });
  const clicks: Event[] = [];
  const nativeClick = (event: Event) => {
    clicks.push(event);
  };
  submit.element().addEventListener("click", nativeClick);
  const submits: Event[] = [];
  const nativeSubmit = (event: Event) => {
    submits.push(event);
  };
  const form = submit.element().closest("form");
  expect(form).not.toBeNull();
  form!.addEventListener("submit", nativeSubmit);
  await submit.click();
  expect(beforeSend).toHaveBeenCalledOnce();
  expect(submits).toHaveLength(0);
  expect(clicks[0]?.defaultPrevented).toBe(true);
  await editor.click();
  await userEvent.keyboard("{Enter}{Enter}");
  expect(beforeSend).toHaveBeenCalledOnce();
  expect(
    dispatchedCommands().filter((c) => c.type === "message.dispatch" && c.text === "Original task"),
  ).toHaveLength(0);
  await act(() => release(true));
  await vi.waitFor(() =>
    expect(
      dispatchedCommands().filter(
        (c) => c.type === "message.dispatch" && c.text === "Original task",
      ),
    ).toHaveLength(1),
  );
  expect(submits.every((event) => event.defaultPrevented)).toBe(true);
  form!.removeEventListener("submit", nativeSubmit);
  submit.element().removeEventListener("click", nativeClick);
});
