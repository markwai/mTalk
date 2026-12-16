import { selectUsageHost } from "@t3tools/shared/mtalk/usage/host";
import {
  applyServerProviderCheckStamps,
  applyUsageLimitSourceCheckStamps,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  serverProviderCheckStamps,
  UsageLimitSourceId,
  usageLimitSourceCheckStamps,
  type ServerProvider,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { mSource } from "gt-react-native";
import { describe, expect, it } from "vite-plus/test";
import {
  buildSubscriptionUsageSnapshot,
  subscriptionUsageTimeline,
} from "./subscriptionUsageSnapshot";

const checkedAt = "2026-09-05T12:00:00.000Z";
const now = Date.parse(checkedAt);
const window = {
  id: "session",
  kind: "session",
  label: "5 hours",
  usedPercent: 40,
  resetsAt: "2026-09-05T12:10:00.000Z",
} as const;
const limits = { checkedAt, windows: [window] };
const deepLink = "t3code-dev://settings/usage?tab=limits";
function provider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: "private@example.com" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: limits,
    ...overrides,
  };
}
function presentations(providers: readonly ServerProvider[] = [provider()]) {
  return new Map([
    [
      EnvironmentId.make("env"),
      { entry: { target: { label: "Remote" } }, serverConfig: { providers } },
    ],
  ]);
}

describe("subscription widget snapshots", () => {
  it("uses provider data and its observation time without exposing account emails", () => {
    const snapshot = buildSubscriptionUsageSnapshot(
      presentations([provider({ displayName: "private@example.com" })]),
      deepLink,
    );
    expect(snapshot.checkedAt).toBe(now);
    expect(snapshot.providers[0]).toMatchObject({
      name: "Codex",
      windows: [{ remaining: 60 }],
      expiresAt: now + 10 * 60_000,
    });
    expect(snapshot.url).toBe(deepLink);
    expect(JSON.stringify(snapshot)).not.toContain("private@example.com");
  });
  it("uses the freshest copy of an account across environments before pooling", () => {
    const input = presentations();
    input.set(EnvironmentId.make("other"), {
      entry: { target: { label: "Other" } },
      serverConfig: {
        providers: [
          provider({
            usageLimits: {
              checkedAt: new Date(now + 60_000).toISOString(),
              windows: [{ ...window, usedPercent: 80 }],
            },
          }),
        ],
      },
    });
    const snapshot = buildSubscriptionUsageSnapshot(input, deepLink);
    expect(snapshot.providers[0]?.detail).toBe("Subscription remaining");
    expect(snapshot.providers[0]?.windows[0]?.remaining).toBe(20);
  });
  it("extends widget expiry after unchanged polls via check-stamp deltas without resending catalogs", () => {
    const farReset = "2026-09-05T18:00:00.000Z";
    const models = Array.from({ length: 20 }, (_, index) => ({
      slug: `model-${index}`,
      name: `Model ${index}`,
      isCustom: false,
      capabilities: null,
    }));
    const initialProvider = provider({
      models,
      usageLimits: { checkedAt, windows: [{ ...window, resetsAt: farReset }] },
    });
    const initialHub: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy",
      label: "Team Hub",
      checkedAt,
      accounts: [
        {
          id: "claude-acc",
          driver: ProviderDriverKind.make("claudeAgent"),
          email: "claude@example.com",
          models: ["claude-sonnet"],
          usageLimits: { checkedAt, windows: [{ ...window, resetsAt: farReset }] },
        },
      ],
    };

    const makePresentations = (
      providers: ReadonlyArray<ServerProvider>,
      usageLimitSources: ReadonlyArray<UsageLimitSourceSnapshot>,
    ) =>
      new Map([
        [
          EnvironmentId.make("env"),
          {
            entry: { target: { label: "Remote" } },
            serverConfig: { providers, usageLimitSources },
          },
        ],
      ]);

    const before = buildSubscriptionUsageSnapshot(
      makePresentations([initialProvider], [initialHub]),
      deepLink,
    );
    expect(before.checkedAt).toBe(now);
    expect(before.providers.map((entry) => entry.expiresAt)).toEqual([
      now + 15 * 60_000,
      now + 15 * 60_000,
    ]);

    const tenMinutesLater = "2026-09-05T12:10:00.000Z";
    const tenMinutesLaterMs = Date.parse(tenMinutesLater);
    const providerStamps = serverProviderCheckStamps(
      [initialProvider],
      [
        {
          ...initialProvider,
          checkedAt: tenMinutesLater,
          usageLimits: { ...initialProvider.usageLimits!, checkedAt: tenMinutesLater },
        },
      ],
    );
    const sourceStamps = usageLimitSourceCheckStamps(
      [initialHub],
      [
        {
          ...initialHub,
          checkedAt: tenMinutesLater,
          accounts: [
            {
              ...initialHub.accounts[0]!,
              usageLimits: { ...initialHub.accounts[0]!.usageLimits, checkedAt: tenMinutesLater },
            },
          ],
        },
      ],
    );

    const updatedProviders = applyServerProviderCheckStamps([initialProvider], providerStamps);
    const updatedSources = applyUsageLimitSourceCheckStamps([initialHub], sourceStamps);
    expect(updatedProviders[0]?.models).toBe(models);
    expect(updatedSources[0]?.accounts[0]?.models).toBe(initialHub.accounts[0]?.models);

    const after = buildSubscriptionUsageSnapshot(
      makePresentations(updatedProviders, updatedSources),
      deepLink,
    );
    expect(after.checkedAt).toBe(tenMinutesLaterMs);
    expect(after.providers.map((entry) => entry.expiresAt)).toEqual([
      tenMinutesLaterMs + 15 * 60_000,
      tenMinutesLaterMs + 15 * 60_000,
    ]);
  });
});

it("widget merges all direct and gathered accounts regardless of host preference, retaining its existing expiry", () => {
  const cedar = EnvironmentId.make("cedar");
  const birch = EnvironmentId.make("birch");
  const choice = {
    version: 1 as const,
    environmentId: cedar,
    label: "Cedar Mac",
    savedAt: checkedAt,
  };
  const mac = (email: string, usedPercent: number) => ({
    entry: { target: { label: email.split("@")[0]! } },
    connection: { phase: "connected" },
    serverConfig: {
      providers: [],
      mtalkUsageHost: choice,
      usageLimitSources: [
        {
          id: UsageLimitSourceId.make("hub"),
          kind: "cliproxy" as const,
          label: "Hub",
          checkedAt,
          accounts: [
            {
              id: email,
              email,
              driver: ProviderDriverKind.make("codex"),
              usageLimits: {
                checkedAt,
                windows: [{ ...window, usedPercent, resetsAt: "2026-09-05T13:00:00.000Z" }],
              },
            },
          ],
        },
      ],
    },
  });
  const fleet = new Map([
    [cedar, mac("cedar@example.com", 20)],
    [birch, mac("birch@example.com", 70)],
  ]);
  const own = mac("cedar@example.com", 20);
  const gathered = buildSubscriptionUsageSnapshot(
    new Map([
      [
        cedar,
        {
          ...own,
          serverConfig: {
            ...own.serverConfig,
            mtalkFleetUsage: {
              version: 1,
              gatheredAt: checkedAt,
              machines: [
                {
                  environmentId: birch,
                  label: "Birch Mac",
                  readAt: checkedAt,
                  providers: [],
                  sources: mac("birch@example.com", 70).serverConfig.usageLimitSources,
                  lastReachedAt: checkedAt,
                  unreachableSince: checkedAt,
                },
              ],
            },
          },
        },
      ],
    ]),
    deepLink,
  );
  expect(gathered.providers[0]?.windows[0]?.remaining).toBe(55);
  expect(gathered.providers[0]?.windows[0]?.accounts).toHaveLength(2);
  const hostSnapshot = buildSubscriptionUsageSnapshot(fleet, deepLink);
  expect(hostSnapshot.providers[0]?.windows[0]?.remaining).toBe(55);
  expect(hostSnapshot.providers[0]?.windows[0]?.accounts).toHaveLength(2);
  expect(JSON.stringify(hostSnapshot)).not.toContain("Read by");
  fleet.delete(cedar);
  expect(buildSubscriptionUsageSnapshot(fleet, deepLink).providers[0]?.windows[0]?.remaining).toBe(
    30,
  );
  fleet.set(cedar, mac("cedar@example.com", 20));
  for (const [id, presentation] of fleet)
    fleet.set(id, { ...presentation, connection: { phase: "disconnected" } });
  const retained = buildSubscriptionUsageSnapshot(fleet, deepLink);
  expect(retained.providers[0]?.windows[0]?.remaining).toBe(55);
  expect(retained.providers[0]?.windows[0]?.accounts).toHaveLength(2);
  expect(retained.providers[0]?.expiresAt).toBe(now + 15 * 60_000);
  expect(selectUsageHost(fleet).reason).toBeNull();
  const timeline = subscriptionUsageTimeline(retained, now + 14 * 60_000, mSource);
  expect(timeline[0]?.props.providers[0]?.windows[0]?.remaining).toBe(55);
  expect(timeline.at(-1)?.props.providers[0]?.windows).toEqual([]);
  fleet.set(cedar, {
    ...fleet.get(cedar)!,
    serverConfig: { ...fleet.get(cedar)!.serverConfig, usageLimitSources: [] },
  });
  expect(selectUsageHost(fleet).reason).toBeNull();
  expect(buildSubscriptionUsageSnapshot(fleet, deepLink).providers[0]?.windows[0]?.remaining).toBe(
    30,
  );
  fleet.set(birch, { ...fleet.get(birch)!, connection: { phase: "connected" } });
  expect(selectUsageHost(fleet).reason).toBe("unreachable");
  expect(buildSubscriptionUsageSnapshot(fleet, deepLink).providers[0]?.windows[0]?.remaining).toBe(
    30,
  );
});
