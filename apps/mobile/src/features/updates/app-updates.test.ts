import { AppState } from "react-native";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createAppUpdateDeferral,
  isAppUpdateCheckAvailable,
  installAppUpdateChecks,
  runAppUpdateCheck,
  type AppUpdateClient,
} from "./app-updates";

vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
  },
}));

function makeUpdateClient(overrides: Partial<AppUpdateClient> = {}): AppUpdateClient {
  return {
    isEnabled: true,
    checkForUpdateAsync: vi.fn(async () => ({
      isAvailable: false,
      isRollBackToEmbedded: false,
    })),
    fetchUpdateAsync: vi.fn(async () => ({
      isNew: true,
      isRollBackToEmbedded: false,
    })),
    reloadAsync: vi.fn(async () => {}),
    ...overrides,
  };
}

describe("mTalk app updates", () => {
  it("ignores enabled update clients and pending installs", async () => {
    const client = makeUpdateClient();
    const deferral = createAppUpdateDeferral();
    deferral.pendingInstall = true;
    const onStateChange = vi.fn();
    expect(isAppUpdateCheckAvailable(client)).toBe(false);

    await runAppUpdateCheck({ client, deferral, applyMode: "immediate", onStateChange });

    expect(client.checkForUpdateAsync).not.toHaveBeenCalled();
    expect(client.fetchUpdateAsync).not.toHaveBeenCalled();
    expect(client.reloadAsync).not.toHaveBeenCalled();
    expect(onStateChange).not.toHaveBeenCalled();
  });

  it("installs no launch or foreground checks", () => {
    const client = makeUpdateClient();
    const dispose = installAppUpdateChecks(client);
    dispose();
    expect(client.checkForUpdateAsync).not.toHaveBeenCalled();
    expect(AppState.addEventListener).not.toHaveBeenCalled();
  });
});
