import { describe, expect, it } from "vite-plus/test";
import {
  matchHubSourceAccount,
  sortHubAccounts,
  sortUsageAccountRows,
  summarizeAccountCapabilities,
} from "./accountTable.ts";
import type { HubAccount, UsageLimitSourceAccount } from "@t3tools/contracts";
import type { UsageAccountRow } from "./rows.ts";

const NOW = Date.parse("2026-12-12T20:00:00.000Z");

function row(overrides: {
  id: string;
  email: string;
  priority: number;
  createdAt?: string;
  usedPercent?: number;
  resetsAt?: string;
  disabled?: boolean;
  cooldownUntil?: string;
}): UsageAccountRow {
  return {
    key: `codex:${overrides.id}`,
    account: undefined,
    state: {
      id: overrides.id,
      driver: "codex",
      email: overrides.email,
      disabled: overrides.disabled ?? false,
      priority: overrides.priority,
      unavailable: false,
      observedAt: "2026-12-12T19:59:00.000Z",
      ...(overrides.createdAt ? { createdAt: overrides.createdAt } : {}),
      ...(overrides.cooldownUntil ? { cooldownUntil: overrides.cooldownUntil } : {}),
      windows:
        overrides.usedPercent !== undefined
          ? [
              {
                id: "quota:weekly",
                label: "Weekly",
                kind: "weekly",
                usedPercent: overrides.usedPercent,
                ...(overrides.resetsAt ? { resetsAt: overrides.resetsAt } : {}),
              },
            ]
          : [],
    },
    checkedAt: "2026-12-12T19:59:00.000Z",
    sourceLabel: "Codex hub",
    name: overrides.email,
    driver: "codex",
  };
}

describe("sortUsageAccountRows", () => {
  const rows = [
    row({
      id: "a",
      email: "alpha@example.com",
      priority: 90,
      createdAt: "2026-12-10T10:00:00.000Z",
      usedPercent: 40,
      resetsAt: "2026-12-18T10:00:00.000Z",
    }),
    row({
      id: "b",
      email: "beta@example.com",
      priority: 100,
      createdAt: "2026-12-12T15:00:00.000Z",
      usedPercent: 80,
      resetsAt: "2026-12-14T10:00:00.000Z",
      cooldownUntil: "2026-12-12T20:10:00.000Z",
    }),
    row({
      id: "c",
      email: "gamma@example.com",
      priority: 80,
      createdAt: "2026-12-11T12:00:00.000Z",
      usedPercent: 10,
      disabled: true,
    }),
  ];

  it("sorts by priority with disabled rows last", () => {
    expect(sortUsageAccountRows(rows, "priority", "desc", NOW).map((r) => r.state?.id)).toEqual([
      "b",
      "a",
      "c",
    ]);
  });

  it("sorts by recently added", () => {
    expect(sortUsageAccountRows(rows, "recent", "desc", NOW).map((r) => r.state?.id)).toEqual([
      "b",
      "c",
      "a",
    ]);
  });

  it("sorts by remaining usage (active accounts by remaining %, disabled/unknown last)", () => {
    expect(sortUsageAccountRows(rows, "usage", "desc", NOW).map((r) => r.state?.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(sortUsageAccountRows(rows, "usage", "asc", NOW).map((r) => r.state?.id)).toEqual([
      "b",
      "a",
      "c",
    ]);
  });

  it("sorts by soonest reset with unknown resets last", () => {
    expect(sortUsageAccountRows(rows, "reset", "asc", NOW).map((r) => r.state?.id)).toEqual([
      "b",
      "a",
      "c",
    ]);
  });

  it("sorts by status (healthy -> cooling -> disabled)", () => {
    expect(sortUsageAccountRows(rows, "status", "asc", NOW).map((r) => r.state?.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("picks the earliest future reset across mixed session and weekly windows", () => {
    const baseA = rows[0]!;
    const baseB = rows[1]!;
    const mixed: UsageAccountRow[] = [
      {
        ...baseA,
        key: "early-session",
        state: {
          ...baseA.state!,
          id: "early-session",
          email: "early@example.com",
          windows: [
            {
              id: "session",
              kind: "session",
              label: "Session",
              usedPercent: 10,
              resetsAt: "2026-12-12T20:10:00.000Z",
            },
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 10,
              resetsAt: "2026-12-16T07:20:00.000Z",
            },
          ],
        },
      },
      {
        ...baseB,
        key: "later-session",
        state: {
          ...baseB.state!,
          id: "later-session",
          email: "later@example.com",
          windows: [
            {
              id: "session",
              kind: "session",
              label: "Session",
              usedPercent: 20,
              resetsAt: "2026-12-12T21:00:00.000Z",
            },
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 20,
              resetsAt: "2026-12-14T22:00:00.000Z",
            },
          ],
        },
      },
    ];
    expect(sortUsageAccountRows(mixed, "reset", "asc", NOW).map((r) => r.state?.id)).toEqual([
      "early-session",
      "later-session",
    ]);
  });
});

describe("hub account sorting and identity join", () => {
  const acctA: HubAccount = {
    id: "slot-1.json",
    name: "slot-1.json",
    provider: "codex",
    email: "alice@example.com",
    disabled: false,
    configurable: true,
    revision: "rev-a",
  };
  const acctB: HubAccount = {
    id: "slot-2.json",
    name: "slot-2.json",
    provider: "codex",
    email: "bob@example.com",
    disabled: false,
    configurable: true,
    revision: "rev-b",
  };
  const readings: UsageLimitSourceAccount[] = [
    {
      id: "slot-1.json",
      driver: "codex" as never,
      email: "replaced@example.com",
      usageLimits: {
        checkedAt: "2026-12-12T19:59:00.000Z",
        windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 5 }],
      },
    },
    {
      id: "slot-2.json",
      driver: "codex" as never,
      email: "bob@example.com",
      usageLimits: {
        checkedAt: "2026-12-12T19:59:00.000Z",
        windows: [
          {
            id: "weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 40,
            resetsAt: "2026-12-13T00:00:00.000Z",
          },
        ],
      },
    },
  ];

  it("refuses to join a stale quota reading whose driver, email, or workspace does not match the live account", () => {
    expect(matchHubSourceAccount(acctA, readings)).toBeUndefined();
    expect(matchHubSourceAccount({ ...acctB, provider: "claude" }, readings)).toBeUndefined();
    expect(matchHubSourceAccount({ ...acctB, email: undefined }, readings)).toBeUndefined();
    expect(
      matchHubSourceAccount({ ...acctB, email: undefined, workspaceId: undefined }, [
        { ...readings[1]!, email: undefined, workspaceId: undefined },
      ]),
    ).toBeUndefined();
    expect(matchHubSourceAccount({ ...acctB, workspaceId: "ws-other" }, readings)).toBeUndefined();
    expect(matchHubSourceAccount(acctB, readings)?.email).toBe("bob@example.com");
    expect(
      sortHubAccounts([acctA, acctB], readings, "usage", "desc", NOW).map((a) => a.id),
    ).toEqual(["slot-2.json", "slot-1.json"]);
  });
});

describe("summarizeAccountCapabilities", () => {
  it("extracts elevated cyber access, speed tiers, and key model badges", () => {
    const badges = summarizeAccountCapabilities({
      keptForFable: true,
      capabilities: {
        checkedAt: "2026-12-12T19:59:00.000Z",
        models: ["gpt-6.3-astra", "gpt-6.2-sol"],
        speedTiers: ["fast", "ultrafast"],
        cyberAccess: ["standard", "trusted-security"],
        daybreak: "enabled",
      },
    });
    expect(badges.map((b) => b.label)).toEqual([
      "Kept for Fable",
      "Cyber: trusted-security",
      "Daybreak: enabled",
      "Ultrafast",
      "Astra 6.3",
    ]);

    // Fresh capabilities replace stale routedModels rather than unioning them.
    const replaced = summarizeAccountCapabilities({
      capabilities: {
        checkedAt: "2026-12-12T20:00:00.000Z",
        models: ["claude-opus-5-5"],
      },
      routedModels: ["claude-fable-5-2", "claude-opus-5-5"],
    });
    expect(replaced.map((b) => b.id)).toEqual([]);
  });
});
