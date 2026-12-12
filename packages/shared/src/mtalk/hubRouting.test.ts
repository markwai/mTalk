import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { HubRoutingPolicy, HubRoutingWritePolicy } from "@t3tools/contracts";

const decodePersistedPolicy = Schema.decodeUnknownOption(HubRoutingPolicy);
const decodeWritePolicy = Schema.decodeUnknownOption(HubRoutingWritePolicy);
import {
  NOT_FABLE_EXCLUDED_MODELS,
  matchHubRoutingTier,
  matchesHubRoutingPattern,
  planHubQuickUnkeep,
  planHubReleaseAllKeeps,
  planHubRouting,
  validateHubRoutingPattern,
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

describe("regex hub routing patterns", () => {
  const sumanyu9 = {
    name: "codex-afb241cf-sumanyu+9@hamming.ai-pro.json",
    email: "sumanyu+9@hamming.ai",
    workspaceId: "ba473e26-83f9-4091-89bb-1c9646659992",
  };
  const markWai = {
    name: "codex-42228ce8-mark.wai@hamming.ai-pro.json",
    email: "mark.wai@hamming.ai",
    workspaceId: "50ef098f-06e6-472e-92d7-e07394f7f176",
  };

  it("matches /regex/ patterns, respects the i flag, and rejects malformed, too-long, or unsafe patterns", () => {
    expect(validateHubRoutingPattern("/^sumanyu\\+[79]/")).toBeNull();
    expect(validateHubRoutingPattern("/^mark/i")).toBeNull();
    expect(validateHubRoutingPattern("/^(?:sumanyu)+/")).toBeNull();
    expect(validateHubRoutingPattern("/[unclosed/")).toBe("invalid_regex");
    expect(validateHubRoutingPattern("/unclosed")).toBe("unclosed_regex");
    expect(validateHubRoutingPattern("//")).toBe("empty_regex");
    expect(validateHubRoutingPattern("/foo/g")).toBe("unsupported_flags");
    expect(validateHubRoutingPattern("/(a+)+/")).toBe("unsafe_regex");
    expect(validateHubRoutingPattern("/(a|aa)+/")).toBe("unsafe_regex");
    expect(validateHubRoutingPattern("/.*.*.*/")).toBe("unsafe_regex");
    expect(validateHubRoutingPattern("/(?=mark)/")).toBe("unsafe_regex");
    expect(validateHubRoutingPattern("/(a)\\1/")).toBe("unsafe_regex");
    expect(validateHubRoutingPattern(`/${"a".repeat(198)}/`)).toBeNull();
    expect(validateHubRoutingPattern(`/${"a".repeat(199)}/`)).toBe("too_long");
    expect(validateHubRoutingPattern("mark*")).toBeNull();

    expect(matchesHubRoutingPattern("/^sumanyu\\+[79]/", sumanyu9)).toBe(true);
    expect(matchesHubRoutingPattern("/^sumanyu\\+[79]/", markWai)).toBe(false);
    expect(matchesHubRoutingPattern("/^Mark/", markWai)).toBe(false);
    expect(matchesHubRoutingPattern("/^Mark/i", markWai)).toBe(true);
    expect(matchesHubRoutingPattern("/@hamming\\.ai$/i", markWai)).toBe(true);
    expect(matchesHubRoutingPattern("/[unclosed/", sumanyu9)).toBe(false);

    // Persisted policy schema preserves legacy slash-prefixed patterns on read, while write schema rejects them.
    const legacy = {
      version: 1,
      enabled: true,
      tiers: { claude: ["/work*"], codex: [] },
      fableReserve: true,
      savedAt: "2026-12-10T20:00:00.000Z",
    };
    expect(decodePersistedPolicy(legacy)._tag).toBe("Some");
    expect(decodeWritePolicy(legacy)._tag).toBe("None");
  });
});
