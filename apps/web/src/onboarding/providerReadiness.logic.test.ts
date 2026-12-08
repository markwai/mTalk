import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { vendorCliInstallCommand } from "@t3tools/shared/vendorCliInstall";
import { describe, expect, it } from "vite-plus/test";

import {
  getOnboardingProviderState,
  resolveOnboardingProviderLoginCommand,
  resolveProviderSuggestedTerminalAction,
} from "./providerReadiness.logic";

const readyCodex: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "unknown" },
  checkedAt: "2026-08-23T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

describe("getOnboardingProviderState", () => {
  it("treats authenticated providers as ready only when their provider status is ready", () => {
    expect(getOnboardingProviderState({ ...readyCodex, auth: { status: "authenticated" } })).toBe(
      "ready",
    );
    expect(
      getOnboardingProviderState({
        ...readyCodex,
        auth: { status: "authenticated" },
        status: "error",
      }),
    ).toBe("attention");
    expect(
      getOnboardingProviderState({
        ...readyCodex,
        auth: { status: "authenticated" },
        status: "warning",
      }),
    ).toBe("attention");
  });

  it("offers sign-in only when the server reports an authentication failure", () => {
    expect(
      getOnboardingProviderState({
        ...readyCodex,
        status: "error",
        auth: { status: "unauthenticated" },
      }),
    ).toBe("signIn");
    expect(getOnboardingProviderState({ ...readyCodex, status: "error" })).toBe("attention");
    expect(getOnboardingProviderState({ ...readyCodex, status: "warning" })).toBe("attention");
  });

  it("offers installation only when an enabled provider is missing", () => {
    expect(getOnboardingProviderState({ ...readyCodex, installed: false, status: "error" })).toBe(
      "install",
    );
  });
});

describe("resolveOnboardingProviderLoginCommand", () => {
  it("quotes a Codex path with spaces for PowerShell", () => {
    expect(
      resolveOnboardingProviderLoginCommand(
        readyCodex,
        {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              config: {
                binaryPath: "C:\\Program Files\\Codex & Tools\\codex.exe",
              },
            },
          },
        },
        "windows",
      ),
    ).toBe("& 'C:\\Program Files\\Codex & Tools\\codex.exe' login");
  });
});

describe("resolveProviderSuggestedTerminalAction", () => {
  it("suggests install commands for missing Codex, Claude, and OpenCode CLIs", () => {
    expect(
      resolveProviderSuggestedTerminalAction(
        { ...readyCodex, installed: false },
        DEFAULT_SERVER_SETTINGS,
        "darwin",
      ),
    ).toEqual({
      kind: "install",
      command: vendorCliInstallCommand("codex", "darwin"),
    });

    expect(
      resolveProviderSuggestedTerminalAction(
        {
          ...readyCodex,
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          installed: false,
        },
        DEFAULT_SERVER_SETTINGS,
        "darwin",
      ),
    ).toEqual({
      kind: "install",
      command: vendorCliInstallCommand("claudeAgent", "darwin"),
    });

    expect(
      resolveProviderSuggestedTerminalAction(
        {
          ...readyCodex,
          instanceId: ProviderInstanceId.make("opencode"),
          driver: ProviderDriverKind.make("opencode"),
          installed: false,
        },
        DEFAULT_SERVER_SETTINGS,
        "darwin",
      ),
    ).toEqual({
      kind: "install",
      command: "npm install -g opencode-ai@latest",
    });
  });

  it("suggests sign-in commands for installed unauthenticated Codex/Claude providers", () => {
    expect(
      resolveProviderSuggestedTerminalAction(
        { ...readyCodex, installed: true, auth: { status: "unauthenticated" } },
        DEFAULT_SERVER_SETTINGS,
        "darwin",
      ),
    ).toEqual({
      kind: "signIn",
      command: "codex login",
    });
  });

  it("suggests the vendor's global agy installer, and a shell for ready providers", () => {
    expect(
      resolveProviderSuggestedTerminalAction(
        {
          ...readyCodex,
          instanceId: ProviderInstanceId.make("antigravity"),
          driver: ProviderDriverKind.make("antigravity"),
          installed: false,
        },
        DEFAULT_SERVER_SETTINGS,
        "darwin",
      ),
    ).toEqual({
      kind: "install",
      command: vendorCliInstallCommand("antigravity", "darwin"),
    });

    expect(
      resolveProviderSuggestedTerminalAction(readyCodex, DEFAULT_SERVER_SETTINGS, "darwin"),
    ).toEqual({
      kind: "shell",
      command: null,
    });
  });
});
