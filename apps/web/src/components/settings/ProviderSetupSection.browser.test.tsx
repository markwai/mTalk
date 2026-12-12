import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderAuthState,
  type ProviderInstallState,
  type ServerProvider,
} from "@t3tools/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const setup = vi.hoisted(() => ({
  auth: null as ProviderAuthState | null,
  installation: null as ProviderInstallState | null,
  authState: vi.fn(() => "auth"),
  installState: vi.fn(() => "installation"),
  startAuth: vi.fn(),
  completeAuth: vi.fn(),
  respondAuth: vi.fn(),
  cancelAuth: vi.fn(),
  logoutAuth: vi.fn(),
  startInstall: vi.fn(),
  cancelInstall: vi.fn(),
  removeInstall: vi.fn(),
  confirm: vi.fn(),
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providerAuthState: setup.authState as never,
      providerInstallState: setup.installState as never,
      startProviderAuth: setup.startAuth as never,
      completeProviderAuth: setup.completeAuth as never,
      respondProviderAuth: setup.respondAuth as never,
      cancelProviderAuth: setup.cancelAuth as never,
      logoutProviderAuth: setup.logoutAuth as never,
      startProviderInstall: setup.startInstall as never,
      cancelProviderInstall: setup.cancelInstall as never,
      removeProviderInstallation: setup.removeInstall as never,
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
const queryListeners = vi.hoisted(() => new Set<() => void>());
vi.mock(import("../../state/query"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    queryListeners.add(listener);
    return () => queryListeners.delete(listener);
  };
  return {
    ...(await original()),
    useEnvironmentQuery: ((atom: string) => ({
      data: useSyncExternalStore(subscribe, () =>
        atom === "auth" ? setup.auth : atom === "installation" ? setup.installation : null,
      ),
      error: null,
      isPending: false,
      refresh: vi.fn(),
    })) as never,
  };
});
const publish = () =>
  act(async () => {
    for (const listener of queryListeners) listener();
  });
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: () => ({ dialogs: { confirm: setup.confirm } }) as never,
}));

import { CodexSetupSection } from "./CodexSetupSection";
import { ProviderSetupSection } from "./ProviderSetupSection";

const environmentId = EnvironmentId.make("remote-google");
const instanceId = ProviderInstanceId.make("antigravity_work");
const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("antigravity"),
  installed: true,
  enabled: true,
  version: "test-version",
  status: "error",
  auth: { status: "unauthenticated" },
  checkedAt: "2026-09-02T00:00:00.000Z",
  models: [],
  skills: [],
  slashCommands: [],
  setup: { canAuthenticate: true, canInstall: true },
};

function authState(patch: Partial<ProviderAuthState> = {}): ProviderAuthState {
  return {
    instanceId,
    phase: "waiting",
    flowId: "flow-1",
    authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=test-only",
    expiresAt: "2026-09-02T00:05:00.000Z",
    message: null,
    ...patch,
  };
}

interface SectionOptions {
  readOnly?: boolean;
  provider?: ServerProvider;
  enabled?: boolean;
  binaryPath?: string;
}

function section(options: SectionOptions = {}) {
  return (
    <ProviderSetupSection
      environmentId={environmentId}
      environmentLabel="Remote Google device"
      instanceId={instanceId}
      provider={options.provider ?? provider}
      binaryPath={options.binaryPath}
      enabled={options.enabled ?? true}
      readOnly={options.readOnly ?? false}
      onEnable={vi.fn()}
      displayName="Antigravity"
      managedRuntime
    />
  );
}

async function renderSetup(options: SectionOptions = {}) {
  const screen = await render(section(options));
  const { container } = screen;
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find(
      (element) => element.textContent === label || element.getAttribute("aria-label") === label,
    ) ?? null;
  return Object.assign(screen, {
    button,
    async click(label: string) {
      const target = button(label);
      expect(target, `button ${label}`).not.toBeNull();
      expect(target!.disabled, `${label} disabled`).toBe(false);
      await act(async () => target!.click());
    },
    occurrences: (text: string) => (container.textContent ?? "").split(text).length - 1,
    callbackInput: () =>
      container.querySelector<HTMLInputElement>(`[id="provider-callback-${instanceId}"]`)!,
  });
}

function resetSetup() {
  vi.clearAllMocks();
  setup.auth = authState();
  setup.installation = {
    driver: ProviderDriverKind.make("antigravity"),
    operationId: null,
    phase: "idle",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: null,
    canRemove: false,
    message: null,
  };
  for (const command of [
    setup.startAuth,
    setup.completeAuth,
    setup.cancelAuth,
    setup.logoutAuth,
    setup.startInstall,
    setup.cancelInstall,
    setup.removeInstall,
  ]) {
    command.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  }
  setup.confirm.mockReset().mockResolvedValue(false);
}

it("installs managed Codex separately from signing in, even when a later update is offered", async () => {
  resetSetup();
  const codexId = ProviderInstanceId.make("codex_work");
  const driver = ProviderDriverKind.make("codex");
  setup.auth = authState({
    instanceId: codexId,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
  });
  setup.installation = { ...setup.installation!, driver, version: "1.0.0" };
  setup.startAuth.mockResolvedValue({ _tag: "Success", value: setup.auth });
  const onModeChange = vi.fn();
  const managed = (enabled: boolean) => (
    <CodexSetupSection
      environmentId={environmentId}
      instanceId={codexId}
      provider={{ ...provider, instanceId: codexId, driver, installed: false, enabled }}
      mode="managed"
      enabled={enabled}
      onModeChange={onModeChange}
    />
  );
  await using screen = await render(managed(false));
  const install = screen.getByRole("button", { name: "Install Codex" });
  await expect.element(install).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Enable Codex" }));
  expect(onModeChange).toHaveBeenCalledWith("managed");
  await screen.rerender(managed(true));
  const connect = screen.getByRole("button", { name: "Continue with ChatGPT" });
  await expect.element(connect).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Use existing CLI" })).toBeVisible();
  await userEvent.click(install);
  expect(setup.startInstall).toHaveBeenCalledWith({
    environmentId,
    input: { instanceId: codexId },
  });
  setup.installation = { ...setup.installation, phase: "succeeded", installedVersion: "1.0.0" };
  await publish();
  await expect.element(connect).toBeVisible();
  expect(setup.startAuth).not.toHaveBeenCalled();
  await expect
    .element(screen.getByRole("button", { name: "Update available" }))
    .not.toBeInTheDocument();

  setup.installation = { ...setup.installation, version: "1.1.0" };
  await publish();
  await expect.element(screen.getByRole("button", { name: "Update available" })).toBeVisible();
  await userEvent.click(connect);
  expect(setup.startAuth).toHaveBeenCalledWith({
    environmentId,
    input: expect.objectContaining({ instanceId: codexId, methodId: "chatgpt" }),
  });
  expect(setup.startInstall).toHaveBeenCalledTimes(1);
});

it("keeps Cancel available after disabling Codex and hides Retry until enabled", async () => {
  resetSetup();
  const codexId = ProviderInstanceId.make("codex_work");
  const driver = ProviderDriverKind.make("codex");
  setup.auth = authState({
    instanceId: codexId,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
  });
  setup.installation = { ...setup.installation!, driver };
  const codex = (enabled: boolean) => (
    <ProviderSetupSection
      environmentId={environmentId}
      environmentLabel="Remote device"
      instanceId={codexId}
      provider={{ ...provider, instanceId: codexId, driver, installed: false, enabled }}
      enabled={enabled}
      readOnly={false}
      onEnable={vi.fn()}
      displayName="Codex"
    />
  );
  await using screen = await render(codex(true));
  await userEvent.click(screen.getByRole("button", { name: "Install Codex" }));
  setup.installation = { ...setup.installation, phase: "downloading", operationId: "install-1" };
  await publish();
  await screen.rerender(codex(false));
  await expect.element(screen.getByText(/Downloading/)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Cancel installation" }));
  expect(setup.cancelInstall).toHaveBeenCalledWith({
    environmentId,
    input: { instanceId: codexId, operationId: "install-1" },
  });
  setup.installation = { ...setup.installation, phase: "cancelled" };
  await publish();
  await expect.element(screen.getByRole("button", { name: "Enable Codex" })).toBeEnabled();
  await expect.element(screen.getByRole("button", { name: /install/i })).not.toBeInTheDocument();
  await expect.element(screen.getByText("Not installed.")).not.toBeInTheDocument();
  await screen.rerender(codex(true));
  await expect.element(screen.getByRole("button", { name: "Retry installation" })).toBeEnabled();
});

describe("Antigravity setup", () => {
  it("offers installation before account setup on the selected device", async () => {
    resetSetup();
    setup.auth = authState({ phase: "idle", flowId: null, authorizationUrl: null });
    const unchecked = { ...provider, installed: false, enabled: false };
    await using screen = await renderSetup({ provider: unchecked, enabled: false });
    expect(screen.button("Enable Antigravity")).not.toBeNull();
    expect(screen.button("Install Antigravity")).toBeNull();
    expect(screen.occurrences("Not installed.")).toBe(0);
    await screen.rerender(section({ provider: unchecked, enabled: true }));
    expect(screen.button("Install Antigravity")).toBeNull();
    await screen.rerender(section({ provider: { ...provider, installed: false } }));
    expect(screen.occurrences("Account")).toBe(0);
    await screen.click("Install Antigravity");
    expect(setup.startInstall).toHaveBeenCalledWith({ environmentId, input: { instanceId } });
    expect(setup.startAuth).not.toHaveBeenCalled();
    setup.installation = { ...setup.installation!, installedVersion: "1.0.0", version: "1.1.0" };
    await screen.rerender(section());
    await expect.element(screen.getByRole("button", { name: "Sign in" })).toBeEnabled();
    const update = page.getByRole("button", { name: "Update Antigravity" });
    await expect.element(update).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Update available" }));
    await userEvent.click(update);
    expect(setup.startInstall).toHaveBeenCalledTimes(2);

    setup.installation = { ...setup.installation, phase: "downloading", operationId: "update-1" };
    await publish();
    await screen.click("Cancel installation");
    expect(setup.cancelInstall).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId, operationId: "update-1" },
    });
  });

  it("waits for verified auth after submitting a callback to the selected environment", async () => {
    resetSetup();
    const callbackUrl = "http://127.0.0.1:5555/?state=test-only&code=test-only";
    await using screen = await renderSetup();
    await userEvent.fill(screen.callbackInput(), callbackUrl);
    await screen.click("Continue");

    expect(setup.completeAuth).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId, flowId: "flow-1", callbackUrl },
    });
    expect(screen.occurrences("Signed in.")).toBe(0);
    expect(screen.callbackInput().value).toBe("");

    setup.auth = authState({ phase: "verifying", authorizationUrl: null });
    await publish();
    expect(screen.occurrences("Signed in.")).toBe(0);
    setup.auth = authState({ phase: "succeeded", authorizationUrl: null });
    await screen.rerender(
      section({
        provider: { ...provider, status: "ready", auth: { status: "authenticated" } },
      }),
    );
    expect(screen.occurrences("Signed in.")).toBe(1);
  });
});
