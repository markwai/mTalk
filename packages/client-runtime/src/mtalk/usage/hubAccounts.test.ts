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
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";
import {
  hubAccountConfirmation,
  hubAccountSummary,
  hubAccountsForProvider,
  hubAccountSections,
  providerHubSources,
  hubAccountDetails,
  hubCooldownLabel,
  hubAccountName,
  hubCooldownCurrent,
  hubWaitingProviders,
  pollHubSignIns,
} from "./hubAccounts.ts";

import {
  codexPresence,
  codexFleetPanels,
  codexFleetRows,
  codexHubs,
  codexSignInView,
  codexSignInPrompt,
  type CodexFleetView,
  targetStatus,
  availableCodexAccounts,
  editTargets,
  targetChoices,
} from "./codexFleet.ts";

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
    sourceId: UsageLimitSourceId.make("local"),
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
  });
  it("checks unenrolled workspaces across loaded hubs and shows one editable roster per destination", () => {
    const cedar = EnvironmentId.make("cedar");
    const birch = EnvironmentId.make("birch");
    const pine = EnvironmentId.make("pine");
    const source = { kind: "cliproxy", enabled: true, url: "https://hub.test" };
    const env = {
      connection: { phase: "connected" },
      serverConfig: {
        mtalkHubAccounts: true,
        mtalkCodexFleetAccounts: true,
        settings: {
          usageLimitSources: {
            local: source,
            team: { ...source, url: source.url + "/team/management.html" },
            mirror: { ...source, url: source.url + "/team" },
            work: { ...source, url: source.url + "/work/" },
          },
        },
      },
    } as unknown as NonNullable<Parameters<typeof codexHubs>[1]>;
    const machines = [
      { environmentId: cedar, label: "Cedar" },
      { environmentId: birch, label: "Birch" },
    ];
    const choices = codexHubs(machines[1]!, env);
    expect(choices.map((choice) => choice.hub)).toEqual([
      "hub.test · /",
      "hub.test · team",
      "hub.test · mirror",
      "hub.test · /work",
    ]);
    const origin = {
      ...codexHubs(machines[0]!, env)[0]!,
      manage: false,
      loading: false,
      snapshot: live(codex, other),
    };
    const target = { ...choices[0]!, manage: true, loading: false, snapshot: live(partial) };
    const view: CodexFleetView = {
      environmentId: birch,
      destination: "fleet",
      canSave: true,
      machines,
      envs: new Map([
        [birch, env],
        [cedar, env],
      ]),
      accounts: [{ ...identity, targets: [{ environmentId: birch, sourceId: target.sourceId }] }],
      hubs: [target],
      origin: [target],
      available: [],
      options: [],
      loading: false,
      failed: false,
    };
    const local = {
      ...view,
      environmentId: cedar,
      canSave: false,
      hubs: [origin, target],
      origin: [origin],
      available: [{ hub: origin, account: other }],
    };
    expect(codexFleetRows(local)[0]?.targets[0]?.state).toBe("unknown");
    const repeated = { ...origin, snapshot: live(codex, { ...other, provider: "claude" }) };
    expect(codexFleetRows({ ...view, hubs: [target, repeated] })[0]?.targets[0]?.state).toBe(
      "present",
    );
    const panels = codexFleetPanels([
      local,
      view,
      { ...view, environmentId: pine, destination: "separate" },
    ]);
    expect(panels.get(cedar)?.rows).toEqual([]);
    expect(panels.get(cedar)?.view.available).toEqual(local.available);
    expect(panels.get(pine)?.rows[0]?.targets[0]?.state).toBe("present");
    const row = panels.get(birch)!.rows[0]!.targets[0]!;
    expect(row.state).toBe("unknown");
    expect(row.intent?.hub).toBe("hub.test · /");
    const opening = codexFleetRows({
      ...view,
      hubs: [
        { ...target, snapshot: live() },
        { ...origin, snapshot: null, loading: true },
      ],
    });
    const intent = opening[0]!.targets[0]!.intent!;
    expect(opening[0]!.targets[0]!.state).toBe("missing");
    const rosterConflict = codexFleetRows({
      ...view,
      accounts: [...view.accounts, { ...view.accounts[0]!, workspaceId: "other" }],
    });
    for (const rows of [codexFleetRows(local), panels.get(birch)!.rows, rosterConflict]) {
      const login = codexSignInView(intent, live(partial), rows);
      expect(login.canStart).toBe(true);
      expect(codexSignInPrompt(login.state, mFallback)).toBe("Check workspace");
      expect(codexSignInView(intent, live(codex), rows).state).toBe("present");
      expect(codexSignInView(intent, { ...live(codex), hubRevision: "r2" }, rows).state).toBe(
        "changed",
      );
    }
    expect(codexSignInView(intent, live(partial), codexFleetRows(view)).state).toBe("present");
    const emailOnly = codexFleetRows({
      ...view,
      accounts: [{ email: identity.email, targets: view.accounts[0]!.targets }],
      hubs: [{ ...target, snapshot: live() }, repeated],
    });
    const emailIntent = emailOnly[0]!.targets[0]!.intent!;
    expect(codexSignInView(emailIntent, live(other), emailOnly).state).toBe("unknown");
    expect(codexSignInView(emailIntent, live(codex), emailOnly).state).toBe("present");
    const available = [{ ...origin, snapshot: live(partial, codex, other) }];
    expect(availableCodexAccounts(available, view.accounts).map(({ account }) => account)).toEqual([
      other,
    ]);
    expect(
      availableCodexAccounts(available, [
        { email: identity.email, targets: view.accounts[0]!.targets },
      ]),
    ).toEqual([]);
    expect(codexFleetPanels([local]).get(cedar)?.rows).toHaveLength(1);
  });

  it("exposes and polls only the requested workspace's sign-in on the original hub revision", async () => {
    const intent = {
      identity,
      name: "Cedar",
      hub: "Hub · /work",
      revision: "r1",
      destination: "fleet",
    };
    const session = {
      id: "ours",
      provider: "codex" as const,
      sourceId: live().sourceId,
      fleetRef: codexSignInRef(identity, "r1"),
      url: "https://example.com/authorize",
      expiresAt: "2026-12-11T00:00:00Z",
    };
    const active = { ...live(partial), pending: [session] };
    const ordinary = {
      id: "ordinary",
      provider: session.provider,
      sourceId: session.sourceId,
      expiresAt: session.expiresAt,
    };
    const elsewhere = {
      ...live(),
      waitingElsewhere: [{ ...session, hubRevision: "r2", label: "Other" }],
    };
    const polls: string[] = [];
    const poll = (view: HubAccountsSnapshot) =>
      pollHubSignIns(
        view,
        async (input) => {
          if (input.action === "status") polls.push(input.sessionId);
        },
        { current: false },
      );
    for (const wrong of [
      {
        ...active,
        pending: [
          { ...session, fleetRef: codexSignInRef({ ...identity, workspaceId: "personal" }, "r1") },
        ],
      },
      { ...active, pending: [ordinary] },
      { ...active, pending: [{ ...session, targetId: "recovery" }] },
      { ...active, pending: [{ ...session, sourceId: UsageLimitSourceId.make("another") }] },
      { ...active, hubRevision: "r2" },
      elsewhere,
    ]) {
      const { snapshot: scoped, canStart } = codexSignInView(intent, wrong, undefined);
      expect(canStart).toBe(false);
      expect(scoped.pending).toEqual([]);
      expect(scoped.waitingElsewhere).toEqual([]);
      await poll(scoped);
    }
    expect(polls).toEqual([]);
    const resume = codexSignInView(intent, active, undefined);
    expect(resume.state).toBe("pending");
    expect(resume.snapshot.label).toBe(intent.hub);
    expect(resume.snapshot.pending).toEqual([session]);
    await poll(resume.snapshot);
    expect(polls).toEqual(["ours"]);
    expect(hubAccountsForProvider(elsewhere, "codex").waitingElsewhere).toHaveLength(1);
  });

  it("chooses one hub per Mac, retaining disconnected assignments until explicitly removed", () => {
    const cedar = EnvironmentId.make("cedar");
    const birch = EnvironmentId.make("birch");
    const first = { environmentId: cedar, sourceId: UsageLimitSourceId.make("local") };
    const second = { environmentId: cedar, sourceId: UsageLimitSourceId.make("remote") };
    const offline = { ...first, environmentId: birch };
    const view = {
      machines: [
        { environmentId: cedar, label: "Cedar" },
        { environmentId: birch, label: "Birch" },
      ],
      options: [
        { target: first, label: "First" },
        { target: second, label: "Second" },
        { target: { environmentId: birch }, label: "Birch" },
      ],
    };
    const draft = editTargets("fleet", { ...identity, targets: [first, offline] });
    const rows = targetChoices(view, draft);
    expect(rows.map((row) => row.checked)).toEqual([true, false, true]);
    expect(rows[1]!.next.targets).toEqual([offline, second]);
    expect(rows[2]!.next.targets).toEqual([first]);
    expect(targetChoices(view, rows[2]!.next)[2]!.next.targets).toEqual([first, offline]);
    const unspecified = targetChoices(view, { ...draft, targets: [{ environmentId: cedar }] });
    const selected = unspecified.filter((row) => row.checked);
    expect(selected).toHaveLength(1);
    expect(selected[0]!.next.targets).toEqual([]);
    expect(unspecified[1]!.next.targets).toEqual([second]);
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
  expect(hubAccountSections(selected, "codex", false)).toEqual({ accounts: [codex], pending: [] });
  expect(hubAccountSections(selected, "codex", true)).toEqual({ accounts: [], pending: [session] });
  expect(hubAccountSections(all, undefined, true).accounts).toEqual(all.accounts);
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
