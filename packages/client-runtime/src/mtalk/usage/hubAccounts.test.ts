import type { HubAccount, HubAccountsSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  hubAccountConfirmation,
  hubAccountDetails,
  hubCooldownLabel,
  hubAccountName,
  hubCooldownCurrent,
  hubWaitingProviders,
  pollHubSignIns,
} from "./hubAccounts.ts";

const account = (overrides: Partial<HubAccount> = {}): HubAccount => ({
  id: "a.json",
  name: "a.json",
  provider: "claude",
  email: "a@example.com",
  disabled: false,
  configurable: true,
  revision: "1",
  ...overrides,
});
const snapshot = (accounts: HubAccount[]) =>
  ({ label: "Claude hub", accounts }) as unknown as HubAccountsSnapshot;

const at = (iso: string) => `at ${iso}`;

describe("hub account copy", () => {
  it("warns only when the provider's last working account would go", () => {
    const now = Date.parse("2026-12-08T12:00:00Z");
    const a = account();
    const cooling = account({
      id: "b.json",
      email: "b@example.com",
      cooldownUntil: "2026-12-08T13:00:00Z",
    });
    expect(hubAccountConfirmation(snapshot([a, cooling]), a, true, now)).toContain(
      "New Claude requests through this hub will fail until another account is added.",
    );
    const healthy = account({ id: "c.json", email: "c@example.com" });
    expect(hubAccountConfirmation(snapshot([a, healthy]), a, false, now)).toBe(
      "Turn off a@example.com in Claude hub?",
    );
  });

  it("says a spent window will cool down again, and skips a missing plan", () => {
    expect(
      hubCooldownLabel(
        account({ state: { windows: [] } as unknown as HubAccount["state"] }),
        at,
        0,
      ),
    ).toBe("Clear cooldown");
    const spent = account({
      state: {
        windows: [{ usedPercent: 100, resetsAt: "2026-12-09T00:00:00Z" }],
      } as unknown as HubAccount["state"],
    });
    expect(hubCooldownLabel(spent, at, 0)).toBe(
      "Clear anyway: it will cool down again until at 2026-12-09T00:00:00Z",
    );
    expect(hubCooldownLabel(spent, at, Date.parse("2026-12-09T00:00:00Z"))).toBe("Clear cooldown");
    expect(hubAccountDetails(account({ provider: "codex" }))).toBe("Codex");
    expect(hubAccountName(account({ tag: "workspace" }))).toBe("a@example.com · workspace");
    expect(
      hubCooldownCurrent(
        account({ cooldownUntil: "2026-12-09T00:00:00Z" }),
        Date.parse("2026-12-09T00:00:00Z"),
      ),
    ).toBe(false);
    expect(
      hubWaitingProviders({
        pending: [{ provider: "claude" }],
        waitingElsewhere: [{ provider: "codex" }],
      } as unknown as HubAccountsSnapshot),
    ).toEqual(new Set(["claude", "codex"]));
  });
});

it("releases the polling guard when a sign-in status command rejects", async () => {
  const polling = { current: false };
  const view = { ...snapshot([]), pending: [{ id: "waiting" }] } as unknown as HubAccountsSnapshot;
  await expect(
    pollHubSignIns(
      view,
      async () => {
        expect(polling.current).toBe(true);
        throw new Error("Disconnected");
      },
      polling,
    ),
  ).rejects.toThrow("Disconnected");
  expect(polling.current).toBe(false);
});
