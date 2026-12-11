import type {
  HubRoutingProvider,
  HubRoutingSourceReason,
  UsageHubAccountState,
} from "@t3tools/contracts";
import { matchHubRoutingTier } from "@t3tools/shared/mtalk/hubRouting";
import { mFallback, msg, type M } from "gt-i18n";

export function supportsHubRouting(
  config: { readonly mtalkHubRouting?: boolean } | null | undefined,
): boolean {
  return config?.mtalkHubRouting === true;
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
): {
  readonly tiers: readonly { readonly pattern: string; readonly matched: readonly string[] }[];
  readonly unmatched: readonly string[];
} {
  const providerAccounts = accounts.filter((account) => account.provider === provider);
  const buckets = patterns.map((pattern) => ({ pattern, matched: [] as string[] }));
  const unmatched: string[] = [];
  for (const account of providerAccounts) {
    const match = matchHubRoutingTier(patterns, account);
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
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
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
