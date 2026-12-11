import { describe, expect, it } from "vite-plus/test";
import {
  NOT_FABLE_EXCLUDED_MODELS,
  matchHubRoutingTier,
  matchesHubRoutingPattern,
  planHubQuickUnkeep,
  planHubReleaseAllKeeps,
  planHubRouting,
  type HubRoutingInputAccount,
} from "./hubRouting.ts";

const NOW = Date.parse("2026-12-10T20:00:00.000Z");
const HOUR = 3_600_000;

function account(
  overrides: Partial<HubRoutingInputAccount> & { id: string },
): HubRoutingInputAccount {
  return {
    name: `${overrides.id}.json`,
    provider: "claude",
    currentPriority: 0,
    disabled: false,
    unavailable: false,
    cooldowns: [],
    weekly: null,
    excludedModels: [],
    ...overrides,
  };
}

describe("hubRouting pattern matching", () => {
  it("matches local part, full email with @, and workspace tag case-insensitively", () => {
    const id = {
      name: "codex-abc12345-mark.wai@hamming.ai-pro.json",
      email: "Mark.Wai@hamming.ai",
      workspaceId: "ws-99887766-full",
      tag: "ws-99887",
    };
    expect(matchesHubRoutingPattern("mark*", id)).toBe(true);
    expect(matchesHubRoutingPattern("dev*", id)).toBe(false);
    expect(matchesHubRoutingPattern("*@hamming.ai", id)).toBe(true);
    expect(matchesHubRoutingPattern("*@gmail.com", id)).toBe(false);
    // Patterns without '@' match only the local part, filename, workspace, or tag—not the domain.
    expect(
      matchesHubRoutingPattern("*hamming*", { name: "dev1.json", email: "dev1@hamming.ai" }),
    ).toBe(false);
    expect(matchesHubRoutingPattern("ws-9988*", id)).toBe(true);
    // Repeated wildcards never cause catastrophic backtracking.
    expect(
      matchesHubRoutingPattern(`${"*".repeat(40)}x`, {
        name: "a".repeat(200),
        email: `${"a".repeat(100)}@example.com`,
      }),
    ).toBe(false);
    expect(matchHubRoutingTier(["dev*", "mark*"], id)).toEqual({ index: 1, pattern: "mark*" });
    expect(matchHubRoutingTier(["dev*"], id)).toEqual({ index: 1, pattern: null });
  });
});

describe("planHubRouting", () => {
  it("orders availability first, then tier (mark* before dev*), then soonest weekly reset", () => {
    const plan = planHubRouting({
      nowMs: NOW,
      policy: { tiers: { claude: ["mark*"], codex: ["mark*"] }, fableReserve: false },
      accounts: [
        account({
          id: "dev1",
          email: "dev1@hamming.ai",
          weekly: { resetMs: NOW + 2 * HOUR, usedFraction: 0.2 },
        }),
        account({
          id: "mark-later",
          email: "mark.wai@hamming.ai",
          weekly: { resetMs: NOW + 48 * HOUR, usedFraction: 0.1 },
        }),
        account({
          id: "mark-sooner",
          email: "markw90@gmail.com",
          weekly: { resetMs: NOW + 12 * HOUR, usedFraction: 0.4 },
        }),
        account({
          id: "mark-exhausted",
          email: "markswai@icloud.com",
          weekly: { resetMs: NOW + 1 * HOUR, usedFraction: 1.0 },
        }),
        account({
          id: "mark-fresh",
          email: "markstevenwai@gmail.com",
          weekly: null,
        }),
      ],
    });

    expect(plan.accounts.map((entry) => entry.id)).toEqual([
      "mark-sooner",
      "mark-later",
      "mark-fresh",
      "dev1",
      "mark-exhausted",
    ]);
    expect(plan.accounts.map((entry) => entry.priority)).toEqual([1000, 990, 980, 970, 960]);
    expect(plan.accounts.find((entry) => entry.id === "mark-exhausted")?.exhausted).toBe(true);
    expect(plan.accounts.find((entry) => entry.id === "dev1")?.matchedTier).toBeUndefined();
  });

  it("moves Codex logins at >=99% weekly below available overflow logins and warns when all exhausted", () => {
    const partial = planHubRouting({
      nowMs: NOW,
      policy: { tiers: { claude: [], codex: ["mark*"] }, fableReserve: false },
      accounts: [
        account({
          id: "mark",
          provider: "codex",
          email: "mark.wai@hamming.ai",
          weekly: { resetMs: NOW + 5 * HOUR, usedFraction: 0.99 },
        }),
        account({
          id: "sumanyu",
          provider: "codex",
          email: "sumanyu+9@hamming.ai",
          weekly: { resetMs: NOW + 72 * HOUR, usedFraction: 0.1 },
        }),
      ],
    });
    expect(partial.accounts.map((entry) => entry.id)).toEqual(["sumanyu", "mark"]);
    expect(partial.warnings).toEqual([]);

    const allOut = planHubRouting({
      nowMs: NOW,
      policy: { tiers: { claude: [], codex: ["mark*"] }, fableReserve: false },
      accounts: [
        account({
          id: "mark",
          provider: "codex",
          email: "mark.wai@hamming.ai",
          weekly: { resetMs: NOW + 5 * HOUR, usedFraction: 0.99 },
        }),
      ],
    });
    expect(allOut.warnings).toHaveLength(1);
    expect(allOut.warnings[0]).toContain("spending credits");
  });

  it("reserves Claude logins at >=75% with Fable left only when a spare can serve non-Fable, preserving custom exclusions", () => {
    const plan = planHubRouting({
      nowMs: NOW,
      policy: { tiers: { claude: ["mark*"], codex: [] }, fableReserve: true },
      accounts: [
        account({
          id: "mark-high",
          email: "markstevenwai@gmail.com",
          currentPriority: 1000,
          weekly: { resetMs: NOW + 24 * HOUR, usedFraction: 0.8 },
          fableUsedFraction: 0.2,
          excludedModels: [],
        }),
        account({
          id: "mark-custom",
          email: "markw90@gmail.com",
          currentPriority: 990,
          weekly: { resetMs: NOW + 25 * HOUR, usedFraction: 0.85 },
          fableUsedFraction: 0.1,
          excludedModels: ["*opus*"],
        }),
        account({
          id: "dev-spare",
          email: "dev1@hamming.ai",
          currentPriority: 980,
          weekly: { resetMs: NOW + 48 * HOUR, usedFraction: 0.1 },
          fableUsedFraction: 0.0,
          excludedModels: [],
        }),
      ],
    });

    expect(plan.writes).toEqual([
      {
        id: "mark-high",
        name: "mark-high.json",
        provider: "claude",
        excludedModels: [...NOT_FABLE_EXCLUDED_MODELS],
      },
    ]);
    expect(plan.accounts.find((entry) => entry.id === "mark-custom")?.keptForFable).toBe(false);
  });

  it("reserves nobody when all Claude logins qualify and no spare remains", () => {
    const plan = planHubRouting({
      nowMs: NOW,
      policy: { tiers: { claude: [], codex: [] }, fableReserve: true },
      accounts: [
        account({
          id: "a",
          currentPriority: 1000,
          weekly: { resetMs: NOW + 10 * HOUR, usedFraction: 0.8 },
          fableUsedFraction: 0.2,
          excludedModels: [...NOT_FABLE_EXCLUDED_MODELS],
        }),
        account({
          id: "b",
          currentPriority: 990,
          weekly: { resetMs: NOW + 12 * HOUR, usedFraction: 0.9 },
          fableUsedFraction: 0.3,
          excludedModels: [],
        }),
      ],
    });
    expect(plan.writes).toEqual([
      { id: "a", name: "a.json", provider: "claude", excludedModels: null },
    ]);
  });

  it("releases mTalk keeps when fableReserve is turned off without touching custom lists", () => {
    const plan = planHubRouting({
      nowMs: NOW,
      policy: { tiers: { claude: [], codex: [] }, fableReserve: false },
      accounts: [
        account({
          id: "kept",
          currentPriority: 1000,
          excludedModels: [...NOT_FABLE_EXCLUDED_MODELS],
        }),
        account({
          id: "custom",
          currentPriority: 990,
          excludedModels: ["*sonnet*"],
        }),
      ],
    });
    expect(plan.writes).toEqual([
      { id: "kept", name: "kept.json", provider: "claude", excludedModels: null },
    ]);
  });

  it("warns when an unrouted API-key entry outranks routed logins", () => {
    const plan = planHubRouting({
      nowMs: NOW,
      policy: { tiers: { claude: [], codex: [] }, fableReserve: false },
      accounts: [account({ id: "a", currentPriority: 1000 })],
      unrouted: [{ id: "api-key", provider: "claude", priority: 2000, label: "sk-ant-config" }],
    });
    expect(plan.warnings).toHaveLength(1);
    expect(plan.warnings[0]).toContain("sk-ant-config");
  });
});

describe("planHubQuickUnkeep & planHubReleaseAllKeeps", () => {
  it("unkeeps when spare has a long non-Fable cooldown, but keeps when cooldown is short or Fable-only", () => {
    const kept = account({ id: "kept", excludedModels: [...NOT_FABLE_EXCLUDED_MODELS] });
    const spareShort = account({
      id: "spare",
      cooldowns: [{ model: "claude-sonnet-5-5", retryAtMs: NOW + 120_000 }],
    });
    expect(planHubQuickUnkeep([kept, spareShort], NOW)).toEqual([]);

    const spareFableOnly = account({
      id: "spare",
      cooldowns: [{ model: "claude-fable-5-2", retryAtMs: NOW + 2 * HOUR }],
    });
    expect(planHubQuickUnkeep([kept, spareFableOnly], NOW)).toEqual([]);

    const spareLong = account({
      id: "spare",
      cooldowns: [{ model: "claude-opus-5-5", retryAtMs: NOW + 2 * HOUR }],
    });
    expect(planHubQuickUnkeep([kept, spareLong], NOW)).toEqual([{ id: "kept", name: "kept.json" }]);
    expect(planHubReleaseAllKeeps([kept, spareShort])).toEqual([{ id: "kept", name: "kept.json" }]);
  });
});
