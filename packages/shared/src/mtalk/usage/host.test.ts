import {
  EnvironmentId,
  ProviderDriverKind,
  UsageLimitSourceId,
  FleetUsageSnapshot,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { collectLimitAccounts, type LimitPresentations } from "../../usageLimits.ts";
import { latestUsageHost, selectUsageHost } from "./host.ts";
const decodeSnapshot = Schema.decodeUnknownSync(FleetUsageSnapshot);
const at = DateTime.formatIso(DateTime.makeUnsafe("2026-12-08T12:00:00Z"));
const later = DateTime.formatIso(DateTime.makeUnsafe("2026-12-08T12:06:00Z"));
const host = EnvironmentId.make("host");
const peer = EnvironmentId.make("peer");
const choice = { version: 1 as const, environmentId: host, label: "Host Mac", savedAt: at };
const source = (
  checkedAt = at,
  email = "account@example.com",
  usedPercent = 42,
): UsageLimitSourceSnapshot => ({
  id: UsageLimitSourceId.make("hub"),
  kind: "cliproxy",
  endpoint: "http://localhost:8317",
  label: "Hub",
  checkedAt,
  accounts: [
    {
      id: "account",
      driver: ProviderDriverKind.make("codex"),
      email,
      usageLimits: {
        checkedAt,
        windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent }],
      },
    },
  ],
});
const snapshot: FleetUsageSnapshot = {
  version: 1,
  gatheredAt: at,
  machines: [
    {
      environmentId: peer,
      label: "Peer Mac",
      readAt: at,
      sources: [source()],
      providers: [],
      lastReachedAt: at,
      unreachableSince: later,
    },
  ],
};
function fleet(): LimitPresentations {
  return new Map([
    [
      host,
      {
        entry: { target: { label: "Host Mac" } },
        connection: { phase: "connected" },
        serverConfig: {
          providers: [],
          mtalkUsageHost: choice,
          mtalkUsageGathering: true,
          mtalkFleetUsage: snapshot,
        },
      },
    ],
  ]);
}
it("adds persisted readings from a sleeping Mac even when the viewer only connects to its host", () => {
  const selected = selectUsageHost(fleet());
  expect(selected.reason).toBeNull();
  expect(collectLimitAccounts(selected.presentations).map((account) => account.email)).toEqual([
    "account@example.com",
  ]);
  expect(selected.presentations.get(peer)?.serverConfig?.mtalkUsageReachability).toEqual({
    lastReachedAt: at,
    unreachableSince: later,
  });
  expect(collectLimitAccounts(selected.presentations)[0]?.redeem).toBeNull();
  expect(
    selectUsageHost(selected.presentations).presentations.get(peer)?.serverConfig
      ?.usageLimitSources,
  ).toEqual([source()]);
});
it("keeps a matching enabled source while its connected Mac is still loading readings", () => {
  const all = new Map(fleet());
  const read = (enabled: boolean, url: string) => {
    all.set(peer, {
      entry: { target: { label: "Peer Mac" } },
      connection: { phase: "connected" },
      serverConfig: {
        providers: [],
        settings: {
          mtalkUsageOwnAgySignIn: false,
          usageLimitSources: {
            [source().id]: { kind: "cliproxy", url, enabled, managementKey: "" },
          },
        },
      },
    });
    return collectLimitAccounts(all).map((a) => a.email);
  };
  expect(read(true, "http://localhost:8317")).toEqual(["account@example.com"]);
  expect(read(false, "http://localhost:8317")).toEqual([]);
  expect(read(true, "http://localhost:8318")).toEqual([]);
  expect(read(true, "http://LOCALHOST:8317/management.html/")).toEqual(["account@example.com"]);
  expect(read(true, "http://127.0.0.1:8317")).toEqual([]);
  expect(read(true, "http://[::1]:8317")).toEqual([]);
});

it("bridges only the same public HTTP endpoint while loading a connected Mac", () => {
  const all = new Map(fleet());
  const owner = all.get(host)!;
  const http = { ...source(), kind: "http" as const, endpoint: "https://quota.test/" };
  all.set(host, {
    ...owner,
    serverConfig: {
      ...owner.serverConfig!,
      mtalkFleetUsage: {
        ...snapshot,
        machines: [{ ...snapshot.machines[0], sources: [http] }],
      },
    },
  });
  const read = (url: string, managementKey = "") => {
    all.set(peer, {
      entry: { target: { label: "Peer Mac" } },
      connection: { phase: "connected" },
      serverConfig: {
        providers: [],
        settings: {
          mtalkUsageOwnAgySignIn: false,
          usageLimitSources: { [http.id]: { kind: "http", url, enabled: true, managementKey } },
        },
      },
    });
    return selectUsageHost(all).presentations.get(peer)?.serverConfig?.usageLimitSources;
  };
  expect(read("https://QUOTA.test:443")).toEqual([http]);
  expect(read("https://quota.test/path")).toEqual([]);
  expect(read("https://quota.test/?scope=other")).toEqual([]);
  expect(read("https://quota.test/", "private")).toEqual([]);
});

it("does not restore a removed source or reuse its reading after an endpoint change", () => {
  const all = new Map(fleet());
  const direct = {
    entry: { target: { label: "Peer Mac" } },
    connection: { phase: "connected" },
    serverConfig: { providers: [] },
  };
  all.set(peer, direct);
  expect(collectLimitAccounts(all)).toEqual([]);

  const replacement = {
    ...source("2026-12-08T11:00:00Z", "new@example.com"),
    endpoint: "http://localhost:8319",
  };
  all.set(peer, { ...direct, serverConfig: { providers: [], usageLimitSources: [replacement] } });
  expect(collectLimitAccounts(all).map((a) => a.email)).toEqual(["new@example.com"]);
});

it("prefers the connected HTTP source when the cached account's endpoint is private", () => {
  const http = (label: string, checkedAt: string) => ({
    id: source().id,
    kind: "http" as const,
    label,
    checkedAt,
    accounts: [],
    quotaAccounts: [{ id: "quota", label, windows: [] }],
  });
  const stale = decodeSnapshot({
    ...snapshot,
    machines: [{ ...snapshot.machines[0], sources: [http("Previous", later)] }],
  });
  const all = new Map(fleet());
  const owner = all.get(host)!;
  all.set(host, { ...owner, serverConfig: { ...owner.serverConfig!, mtalkFleetUsage: stale } });
  const direct = http("Replacement", at);
  all.set(peer, {
    entry: { target: { label: "Peer Mac" } },
    connection: { phase: "connected" },
    serverConfig: { providers: [], usageLimitSources: [direct] },
  });
  expect(selectUsageHost(all).presentations.get(peer)?.serverConfig?.usageLimitSources).toEqual([
    direct,
  ]);
});

it("keeps a fresher direct reading of the same account and never filters a different account", () => {
  const all = new Map(fleet());
  all.set(peer, {
    entry: { target: { label: "Peer Mac" } },
    connection: { phase: "connected" },
    serverConfig: {
      providers: [],
      usageLimitSources: [
        source(later, "account@example.com", 24),
        { ...source(later, "other@example.com"), id: UsageLimitSourceId.make("other") },
      ],
    },
  });
  const accounts = collectLimitAccounts(all);
  expect(accounts.map((account) => account.email)).toEqual([
    "account@example.com",
    "other@example.com",
  ]);
  expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(24);
});
it("lets a newer host reading beat an older direct one", () => {
  const all = new Map(fleet());
  all.set(peer, {
    entry: { target: { label: "Peer Mac" } },
    connection: { phase: "connected" },
    serverConfig: {
      providers: [],
      usageLimitSources: [source("2026-12-08T11:00:00Z", "account@example.com", 10)],
    },
  });
  expect(collectLimitAccounts(all)[0]?.limits.windows[0]?.usedPercent).toBe(42);
});
it("manual selection ignores host snapshots, and old Macs keep the freshest-wins merge", () => {
  expect(collectLimitAccounts(selectUsageHost(fleet(), true).presentations)).toEqual([]);
  const all = new Map(fleet());
  all.set(host, {
    ...all.get(host)!,
    serverConfig: { providers: [], mtalkUsageHost: choice, usageLimitSources: [source()] },
  });
  all.set(peer, {
    entry: { target: { label: "Peer Mac" } },
    connection: { phase: "connected" },
    serverConfig: { providers: [], usageLimitSources: [source(later, "account@example.com", 12)] },
  });
  expect(collectLimitAccounts(all)[0]?.limits.windows[0]?.usedPercent).toBe(12);
});
it("a newer dated clear beats a retained host choice", () => {
  const all = new Map(fleet());
  const clear = { ...choice, environmentId: null, label: null, savedAt: later };
  all.set(peer, {
    entry: { target: { label: "Peer Mac" } },
    serverConfig: { providers: [], mtalkUsageHost: clear },
  });
  expect(latestUsageHost(all)).toEqual(clear);
});

it.each(["invalid", "+999999-01-01T00:00:00.000Z"])(
  "ignores invalid savedAt %s when electing a host",
  (savedAt) => {
    const all = new Map(fleet());
    all.set(peer, {
      entry: { target: { label: "Peer Mac" } },
      serverConfig: { providers: [], mtalkUsageHost: { ...choice, environmentId: peer, savedAt } },
    });
    expect(latestUsageHost(all)).toEqual(choice);
  },
);
