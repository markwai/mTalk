import { describe, expect, it } from "vite-plus/test";

import {
  dismissPostOnboardingCard,
  markPostOnboardingCardEligible,
  POST_ONBOARDING_STORAGE_KEY,
  readPostOnboardingCardState,
  resolvePostOnboardingItems,
  shouldAutoSkipFirstRunWelcome,
} from "./postOnboarding.logic";

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe("postOnboarding.logic", () => {
  it("keeps existing installs inactive until marked eligible, and dismissal sticks", () => {
    const storage = makeMemoryStorage();
    expect(readPostOnboardingCardState(storage)).toEqual({
      eligible: false,
      dismissed: false,
    });

    markPostOnboardingCardEligible(storage);
    expect(readPostOnboardingCardState(storage)).toEqual({
      eligible: true,
      dismissed: false,
    });

    dismissPostOnboardingCard(storage);
    expect(readPostOnboardingCardState(storage)).toEqual({
      eligible: true,
      dismissed: true,
    });

    // Re-marking eligible after dismissal never un-dismisses.
    markPostOnboardingCardEligible(storage);
    expect(readPostOnboardingCardState(storage)).toEqual({
      eligible: true,
      dismissed: true,
    });
  });

  it("handles corrupted storage safely", () => {
    const storage = makeMemoryStorage();
    storage.setItem(POST_ONBOARDING_STORAGE_KEY, "{not-json");
    expect(readPostOnboardingCardState(storage)).toEqual({
      eligible: false,
      dismissed: false,
    });
  });

  it("auto-skips only bare first-run onboarding before user interaction when an agent is ready", () => {
    expect(
      shouldAutoSkipFirstRunWelcome({
        veloMode: "firstRun",
        allowAutoSkip: true,
        userInteracted: false,
        readyCount: 1,
        autoSkipAttempted: false,
      }),
    ).toBe(true);

    expect(
      shouldAutoSkipFirstRunWelcome({
        veloMode: "firstRun",
        allowAutoSkip: true,
        userInteracted: true,
        readyCount: 1,
        autoSkipAttempted: false,
      }),
    ).toBe(false);

    expect(
      shouldAutoSkipFirstRunWelcome({
        veloMode: "firstRun",
        allowAutoSkip: false,
        userInteracted: false,
        readyCount: 1,
        autoSkipAttempted: false,
      }),
    ).toBe(false);

    expect(
      shouldAutoSkipFirstRunWelcome({
        veloMode: "agentsOnly",
        allowAutoSkip: true,
        userInteracted: false,
        readyCount: 1,
        autoSkipAttempted: false,
      }),
    ).toBe(false);

    expect(
      shouldAutoSkipFirstRunWelcome({
        veloMode: "firstRun",
        allowAutoSkip: true,
        userInteracted: false,
        readyCount: 0,
        autoSkipAttempted: false,
      }),
    ).toBe(false);

    expect(
      shouldAutoSkipFirstRunWelcome({
        veloMode: "firstRun",
        allowAutoSkip: true,
        userInteracted: false,
        readyCount: 1,
        autoSkipAttempted: true,
      }),
    ).toBe(false);
  });

  it("shows only still-applicable optional setup items", () => {
    expect(
      resolvePostOnboardingItems({
        environmentCount: 1,
        primaryEnvironmentId: "primary",
        hasInstalledImportSource: true,
        canOperateOrchestration: true,
        cliPathSetupAvailable: true,
      }),
    ).toEqual(["connect-mac", "import-projects", "cli-path"]);

    // Connected to a fleet, no installed CLI import sources, CLI already on PATH -> empty.
    expect(
      resolvePostOnboardingItems({
        environmentCount: 2,
        primaryEnvironmentId: "primary",
        hasInstalledImportSource: false,
        canOperateOrchestration: true,
        cliPathSetupAvailable: false,
      }),
    ).toEqual([]);

    // Read-only connection cannot import projects.
    expect(
      resolvePostOnboardingItems({
        environmentCount: 1,
        primaryEnvironmentId: "primary",
        hasInstalledImportSource: true,
        canOperateOrchestration: false,
        cliPathSetupAvailable: false,
      }),
    ).toEqual(["connect-mac"]);
  });
});
