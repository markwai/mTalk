import {
  EnvironmentId,
  ProviderDriverKind,
  UsageLimitSourceId,
  type HubAccount,
  type HubAccountsSnapshot,
  type ServerProvider,
  type UsageHubAccountState,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { codexSignInRef } from "@t3tools/shared/mtalk/usage/sources";
import { describe, expect, it } from "vite-plus/test";
import {
  hubAccountConfirmation,
  hubAccountSummary,
  hubAccountsForProvider,
  providerHubSources,
  hubAccountDetails,
  hubCooldownLabel,
  hubAccountName,
  hubCooldownCurrent,
  hubWaitingProviders,
  pollHubSignIns,
} from "./hubAccounts.ts";

import { codexPresence, targetStatus, signInState } from "./codexFleet.ts";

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

describe("fleet Codex accounts", () => {
  const identity = { email: "a@example.com", workspaceId: "work" };
  const codex = account({ provider: "codex", email: " A@Example.COM ", workspaceId: "work" });
  const other = { ...codex, workspaceId: "other" };
  const partial = account({ provider: "codex" });
  const live = (...accounts: HubAccount[]): HubAccountsSnapshot => ({
    ...snapshot(accounts),
    hubRevision: "r1",
    pending: [],
    waitingElsewhere: [],
  });
  it("checks actual credentials after OAuth, including same-email workspaces and disabled accounts", () => {
    expect(codexPresence(identity, live(account(), other), false)).toBe("missing");
    expect(codexPresence(identity, live(other, { ...codex, disabled: true }), true)).toBe("off");
    expect(codexPresence(identity, live({ ...codex, error: "unavailable" }), false)).toBe(
      "unavailable",
    );
    expect(codexPresence(identity, live(codex, other), true)).toBe("present");
    expect(codexPresence(identity, live(partial), false)).toBe("present");
    expect(codexPresence(identity, live(partial, other), false)).toBe("unknown");
    expect(codexPresence({ email: identity.email }, live(codex, other), false)).toBe("unknown");
    const intent = { identity, name: "Cedar", revision: "r1", ambiguousEmail: true };
    expect(signInState(intent, live(partial))).toBe("unknown");
    expect(signInState({ ...intent, revision: "changed" }, live(codex))).toBe("changed");
  });
  it("distinguishes a pending sign-in from a disconnected, old or unconfigured Mac", () => {
    const target = { environmentId: EnvironmentId.make("cedar") };
    const row = { ...identity, targets: [target] };
    const connected = (enabled: boolean) =>
      ({
        connection: { phase: "connected" },
        serverConfig: { mtalkHubAccounts: enabled, mtalkCodexFleetAccounts: enabled },
      }) as Parameters<typeof targetStatus>[2];
    expect(targetStatus(target, row, undefined, [], false).state).toBe("offline");
    expect(targetStatus(target, row, connected(false), [], false).state).toBe("unsupported");
    expect(targetStatus(target, row, connected(true), [], false).state).toBe("unconfigured");
    const pending = {
      id: "pending",
      fleetRef: codexSignInRef(identity, "r1"),
      sourceId: UsageLimitSourceId.make("local"),
      provider: "codex" as const,
      expiresAt: "2026-12-11T00:00:00Z",
    };
    expect(codexPresence(identity, { ...live(other), pending: [pending] }, false)).toBe("pending");
    expect(
      codexPresence(
        { ...identity, workspaceId: "third" },
        { ...live(other), pending: [pending] },
        false,
      ),
    ).toBe("busy");
    expect(
      codexPresence(
        identity,
        { ...live(other), pending: [{ ...pending, targetId: other.id }] },
        false,
      ),
    ).toBe("busy");
  });
});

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

const hubId = UsageLimitSourceId.make("hub");
const origin = "http://127.0.0.1:8317";

it("limits accounts, sign-in progress and polling to the selected provider", async () => {
  const codex = account({ id: "b.json", provider: "codex", email: "b@example.com" });
  const session = {
    id: "here",
    sourceId: hubId,
    provider: "codex" as const,
    expiresAt: "2026-12-11T10:00:00Z",
  };
  const elsewhere = {
    id: "there",
    sourceId: UsageLimitSourceId.make("other"),
    hubRevision: "v2",
    provider: "claude",
    label: "Other",
  };
  const all: HubAccountsSnapshot = {
    sourceId: hubId,
    hubRevision: "v1",
    label: "Shared",
    targetedRecovery: true,
    notice: "Signed in as a@example.com",
    accounts: [account(), codex],
    pending: [session],
    waitingElsewhere: [elsewhere],
  };
  const selected = hubAccountsForProvider(all, "codex");
  expect(selected.accounts).toEqual([codex]);
  expect(selected.notice).toBeUndefined();
  expect(selected.waitingElsewhere).toEqual([]);
  expect(hubWaitingProviders(selected)).toEqual(new Set(["codex"]));
  const claude = hubAccountsForProvider(all, "claude");
  expect(claude.waitingElsewhere).toEqual([elsewhere]);
  const polls: unknown[] = [];
  for (const view of [claude, selected])
    await pollHubSignIns(
      view,
      async (input) => {
        polls.push(input);
      },
      { current: false },
    );
  expect(polls).toEqual([
    { sourceId: hubId, hubRevision: "v1", action: "status", sessionId: "here" },
  ]);
  expect(hubAccountsForProvider(all)).toBe(all);
});

describe("provider hub accounts", () => {
  const codex = {
    driver: ProviderDriverKind.make("codex"),
    auth: { status: "authenticated" as const, endpoint: "http://localhost:8317" },
  } satisfies Pick<ServerProvider, "driver" | "auth">;
  const config = { kind: "cliproxy", url: origin, managementKey: "", enabled: true } as const;
  const saved = { [hubId]: config };
  const state: UsageHubAccountState = {
    id: "a.json",
    driver: "codex",
    email: "a@example.com",
    plan: "Pro",
    disabled: true,
    priority: 1,
    unavailable: false,
    windows: [],
  };
  const checked: UsageLimitSourceSnapshot = {
    id: hubId,
    kind: "cliproxy",
    label: "Old name",
    origin,
    endpoint: origin,
    checkedAt: "2026-12-11T00:00:00.000Z",
    accounts: [],
    hubAccountStates: [
      state,
      { ...state, id: "b.json", driver: "claudeAgent", disabled: false },
      {
        ...state,
        id: "claude-deadbeef-owner.json",
        driver: "claudeAgent",
        email: "owner@example.com",
        workspaceId: undefined,
        disabled: false,
      },
      {
        ...state,
        id: "claude-cafebabe-owner.json",
        driver: "claudeAgent",
        email: "owner@example.com",
        workspaceId: undefined,
        disabled: true,
      },
    ],
  };

  it("ignores removed, disabled, moved and repurposed hubs while old snapshots remain", () => {
    expect(providerHubSources(codex, [checked], {})).toEqual([]);
    for (const change of [
      { enabled: false },
      { kind: "http" as const },
      { url: "http://localhost:8318" },
    ]) {
      expect(providerHubSources(codex, [checked], { [hubId]: { ...config, ...change } })).toEqual(
        [],
      );
    }
    expect(
      providerHubSources({ ...codex, driver: ProviderDriverKind.make("cursor") }, [checked], saved),
    ).toEqual([]);
  });

  it("distinguishes paths, keeps unchecked hubs manageable and never copies stale counts", () => {
    const team = UsageLimitSourceId.make("team");
    const sources = providerHubSources(codex, [checked, { ...checked, id: team }], {
      ...saved,
      [team]: { ...config, url: origin + "/team/management.html" },
    });
    expect(sources.map((item) => item.label)).toEqual([
      "127.0.0.1:8317 · /",
      "127.0.0.1:8317 · /team",
    ]);
    expect(sources[1]?.accounts).toBeNull();
    expect(hubAccountSummary(sources)).toBe("Accounts");
    expect(providerHubSources(codex, [], saved)).toMatchObject([{ id: hubId, accounts: null }]);
    const failed = providerHubSources(codex, [{ ...checked, error: "Unavailable" }], saved);
    expect(failed[0]).toMatchObject({ error: "Unavailable", accounts: null });
    expect(hubAccountSummary(failed)).toBe("Accounts");
  });

  it("includes disabled accounts, isolates drivers and falls back to older usage readings", () => {
    const reading = {
      id: "c.json",
      driver: codex.driver,
      email: "c@example.com",
      usageLimits: { checkedAt: checked.checkedAt, windows: [] },
    };
    const matches = providerHubSources(codex, [{ ...checked, accounts: [reading] }], {
      [hubId]: { ...config, url: "http://[::1]:8317/" },
    });
    expect(matches[0]?.accounts).toEqual([
      { id: state.id, identity: state.email, plan: "Pro", disabled: true },
    ]);
    expect(hubAccountSummary(matches)).toBe("1 account · 0 on");
    const fallback = providerHubSources(
      codex,
      [{ ...checked, hubAccountStates: undefined, accounts: [reading] }],
      saved,
    );
    expect(fallback[0]?.accounts).toMatchObject([{ identity: "c@example.com", disabled: false }]);
    expect(hubAccountSummary([...matches, ...fallback])).toBe("2 accounts · 1 on");
    expect(
      hubAccountSummary(providerHubSources(codex, [{ ...checked, hubAccountStates: [] }], saved)),
    ).toBe("0 accounts · 0 on");
    const claude = {
      driver: ProviderDriverKind.make("claudeAgent"),
      auth: { status: "authenticated" as const, endpoint: origin },
    } satisfies Pick<ServerProvider, "driver" | "auth">;
    expect(providerHubSources(claude, [checked], saved)[0]?.accounts).toMatchObject([
      { identity: "a@example.com" },
      { identity: "owner@example.com · deadbeef" },
      { identity: "owner@example.com · cafebabe" },
    ]);
  });
});
