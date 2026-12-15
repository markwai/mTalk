import { LEGACY_HUB_ROUTING_RULES, HubRoutingRules } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type {
  HubRoutingProvider,
  HubRoutingSourceReason,
  UsageHubAccountState,
} from "@t3tools/contracts";
import {
  matchHubRoutingTier,
  validateHubRoutingPattern,
  type HubRoutingPatternError,
} from "@t3tools/shared/mtalk/hubRouting";
import { mFallback, msg, type M } from "gt-i18n";

export { validateHubRoutingPattern, type HubRoutingPatternError };

export function hubRoutingPatternErrorLabel(
  error: HubRoutingPatternError | null | undefined,
  resolve: M = mFallback,
): string | null {
  switch (error) {
    case "too_long":
      return resolve(msg("Pattern must be 200 characters or fewer."));
    case "unclosed_regex":
      return resolve(msg("Close /regex/ patterns with a trailing slash."));
    case "empty_regex":
      return resolve(msg("Regex pattern cannot be empty."));
    case "unsupported_flags":
      return resolve(msg("Only the optional 'i' flag is supported on /regex/ patterns."));
    case "unsafe_regex":
      return resolve(msg("Avoid nested quantifiers, lookarounds, and backreferences."));
    case "invalid_regex":
      return resolve(msg("Invalid regular expression."));
    default:
      return null;
  }
}

export function supportsHubRouting(
  config: { readonly mtalkHubRouting?: boolean } | null | undefined,
): boolean {
  return config?.mtalkHubRouting === true;
}

export function supportsHubRoutingRegex(
  config: { readonly mtalkHubRoutingRegex?: boolean } | null | undefined,
): boolean {
  return config?.mtalkHubRoutingRegex === true;
}

export function supportsHubCapabilityProbe(
  config: { readonly mtalkHubCapabilityProbe?: boolean } | null | undefined,
): boolean {
  return config?.mtalkHubCapabilityProbe === true;
}

export interface HubRoutingPreviewAccount {
  readonly id: string;
  readonly name: string;
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly label: string;
  readonly provider: HubRoutingProvider;
}

export function previewAccountsFromStates(
  states: readonly UsageHubAccountState[],
): readonly HubRoutingPreviewAccount[] {
  const seen = new Set<string>();
  const result: HubRoutingPreviewAccount[] = [];
  for (const state of states) {
    if (state.disabled) continue;
    if (state.driver !== "claudeAgent" && state.driver !== "codex") continue;
    const provider: HubRoutingProvider = state.driver === "claudeAgent" ? "claude" : "codex";
    const key = `${provider}:${state.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const label = state.email?.trim() || state.id;
    result.push({
      id: state.id,
      name: state.id,
      email: state.email,
      workspaceId: state.workspaceId,
      label,
      provider,
    });
  }
  return result;
}

export function previewHubRoutingMatches(
  patterns: readonly string[],
  accounts: readonly HubRoutingPreviewAccount[],
  provider: HubRoutingProvider,
  options?: { readonly allowRegex?: boolean },
): {
  readonly tiers: readonly {
    readonly pattern: string;
    readonly matched: readonly string[];
    readonly error: HubRoutingPatternError | null;
  }[];
  readonly unmatched: readonly string[];
} {
  const allowRegex = options?.allowRegex !== false;
  const providerAccounts = accounts.filter((account) => account.provider === provider);
  const buckets = patterns.map((pattern) => ({
    pattern,
    matched: [] as string[],
    error: validateHubRoutingPattern(pattern),
  }));
  const unmatched: string[] = [];
  for (const account of providerAccounts) {
    const match = allowRegex
      ? matchHubRoutingTier(patterns, account)
      : matchHubRoutingTier(
          patterns.map((pattern) => (pattern.trim().startsWith("/") ? "" : pattern)),
          account,
        );
    if (match.index < buckets.length) {
      buckets[match.index]!.matched.push(account.label);
    } else {
      unmatched.push(account.label);
    }
  }
  return { tiers: buckets, unmatched };
}

export function normalizeHubRoutingPatterns(patterns: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of patterns) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.startsWith("/") ? trimmed : trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

export function hubRoutingReasonLabel(
  reason: HubRoutingSourceReason | undefined,
  resolve: M = mFallback,
): string | null {
  switch (reason) {
    case "remote":
      return resolve(msg("Not routed here (remote hub)"));
    case "ownership-unverified":
      return resolve(msg("Not routed (hub process ownership unverified)"));
    case "paused":
      return resolve(msg("Paused on this Mac"));
    case "disabled":
      return resolve(msg("Hub source disabled"));
    case "dev-server":
      return resolve(msg("Skipped in dev server"));
    case "policy-disabled":
      return resolve(msg("Hub routing is turned off"));
    case "duplicate":
      return resolve(msg("Managed via another entry for the same hub"));
    default:
      return null;
  }
}

export function routingDraft(rules = LEGACY_HUB_ROUTING_RULES) {
  return {
    reserveAt: String(rules.reserveAt),
    claudeOutAt: String(rules.claudeOutAt),
    codexOutAt: String(rules.codexOutAt),
    excludedModels: rules.excludedModels.join(", "),
  };
}
export function routingFields(m: M) {
  return [
    { id: "claudeOutAt", label: m(msg("Move Claude accounts down at (% used)")) },
    { id: "codexOutAt", label: m(msg("Move Codex accounts down at (% used)")) },
    { id: "reserveAt", label: m(msg("Reserve at (% used)")) },
    { id: "excludedModels", label: m(msg("Models to exclude during reserve (comma-separated)")) },
  ] as const;
}
const isRoutingRules = Schema.is(HubRoutingRules);
export function parseRoutingDraft(draft: ReturnType<typeof routingDraft>) {
  const rules = {
    reserveAt: Number(draft.reserveAt),
    claudeOutAt: Number(draft.claudeOutAt),
    codexOutAt: Number(draft.codexOutAt),
    excludedModels: [
      ...new Set(
        draft.excludedModels
          .split(",")
          .map((v) => v.trim())
          .filter(Boolean),
      ),
    ],
  };
  return isRoutingRules(rules) ? rules : null;
}
