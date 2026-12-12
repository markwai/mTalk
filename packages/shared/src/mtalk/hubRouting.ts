import {
  MAX_HUB_ROUTING_PATTERN_LENGTH,
  parseHubRoutingRegex,
  validateHubRoutingPattern,
  type HubRoutingAccountStatus,
  type HubRoutingPatternError,
  type HubRoutingPolicy,
  type HubRoutingProvider,
} from "@t3tools/contracts";

export { MAX_HUB_ROUTING_PATTERN_LENGTH, validateHubRoutingPattern, type HubRoutingPatternError };

export const NOT_FABLE_EXCLUDED_MODELS = ["*haiku*", "*opus*", "*sonnet*"] as const;
export const FABLE_RESERVE_AT = 0.75;
export const HUB_ROUTING_OUT_AT: Readonly<Record<HubRoutingProvider, number>> = {
  claude: 1.0,
  codex: 0.99,
};
export const HUB_ROUTING_SHORT_COOLDOWN_MS = 300_000;
export const HUB_ROUTING_TOP_PRIORITY = 1000;
export const HUB_ROUTING_PRIORITY_STEP = 10;

export interface HubRoutingAccountIdentity {
  readonly name: string;
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly tag?: string | undefined;
}

export interface HubRoutingCooldown {
  readonly model?: string | undefined;
  readonly retryAtMs?: number | undefined;
}

export interface HubRoutingWeeklyWindow {
  readonly resetMs: number;
  readonly usedFraction: number;
}

export interface HubRoutingInputAccount extends HubRoutingAccountIdentity {
  readonly id: string;
  readonly provider: HubRoutingProvider;
  readonly currentPriority: number;
  readonly disabled: boolean;
  readonly unavailable: boolean;
  readonly cooldowns: readonly HubRoutingCooldown[];
  /** Live or saved-header weekly window; null when unknown or unreadable. */
  readonly weekly: HubRoutingWeeklyWindow | null;
  /** Fraction of Claude weekly Fable share used (0..1); null when unavailable. */
  readonly fableUsedFraction?: number | null | undefined;
  /**
   * Current excluded_models read from local file-backed credential.
   * `undefined` means unreadable (never modify exclusions).
   */
  readonly excludedModels?: readonly string[] | undefined;
}

export interface HubRoutingUnroutedEntry {
  readonly id: string;
  readonly provider: HubRoutingProvider;
  readonly priority: number;
  readonly label: string;
}

export interface HubRoutingAccountWrite {
  readonly id: string;
  readonly name: string;
  readonly provider: HubRoutingProvider;
  readonly priority?: number | undefined;
  readonly excludedModels?: readonly string[] | null | undefined;
}

export interface HubRoutingPlan {
  readonly accounts: readonly HubRoutingAccountStatus[];
  readonly writes: readonly HubRoutingAccountWrite[];
  readonly warnings: readonly string[];
}

function globMatch(rawPattern: string, rawText: string): boolean {
  const pattern = rawPattern.toLowerCase();
  const text = rawText.toLowerCase();
  let p = 0;
  let t = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) {
      p += 1;
      t += 1;
    } else if (p < pattern.length && pattern[p] === "*") {
      starIdx = p;
      matchIdx = t;
      p += 1;
    } else if (starIdx !== -1) {
      p = starIdx + 1;
      matchIdx += 1;
      t = matchIdx;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") {
    p += 1;
  }
  return p === pattern.length;
}

export function matchesHubRoutingPattern(
  rawPattern: string,
  account: HubRoutingAccountIdentity,
): boolean {
  const pattern = rawPattern.trim();
  if (!pattern) return false;
  const email = account.email?.trim() ?? "";
  const localPart = email.includes("@") ? email.slice(0, email.indexOf("@")) : email;

  const parsedRegex = parseHubRoutingRegex(pattern);
  if (parsedRegex) {
    if ("error" in parsedRegex) return false;
    const targets = parsedRegex.source.includes("@")
      ? [email, account.name]
      : [
          email,
          localPart,
          account.name,
          account.workspaceId?.trim() ?? "",
          account.workspaceId?.trim().slice(0, 8) ?? "",
          account.tag?.trim() ?? "",
        ];
    return targets.some((candidate) => candidate.length > 0 && parsedRegex.regex.test(candidate));
  }

  if (pattern.includes("@")) {
    return (email.length > 0 && globMatch(pattern, email)) || globMatch(pattern, account.name);
  }
  const candidates = [
    localPart,
    account.name,
    account.workspaceId?.trim() ?? "",
    account.workspaceId?.trim().slice(0, 8) ?? "",
    account.tag?.trim() ?? "",
  ];
  return candidates.some((candidate) => candidate.length > 0 && globMatch(pattern, candidate));
}

export function matchHubRoutingTier(
  patterns: readonly string[],
  account: HubRoutingAccountIdentity,
): { readonly index: number; readonly pattern: string | null } {
  for (let index = 0; index < patterns.length; index += 1) {
    const pattern = patterns[index]!;
    if (matchesHubRoutingPattern(pattern, account)) {
      return { index, pattern };
    }
  }
  return { index: patterns.length, pattern: null };
}

export function isNotFableExclusions(list: readonly string[] | null | undefined): boolean {
  if (!list || list.length !== NOT_FABLE_EXCLUDED_MODELS.length) return false;
  const sorted = [...list].sort();
  return NOT_FABLE_EXCLUDED_MODELS.every((item, index) => sorted[index] === item);
}

export function isOwnableExclusions(list: readonly string[] | undefined): boolean {
  return list !== undefined && (list.length === 0 || isNotFableExclusions(list));
}

export function accountTakesNonFable(
  account: Pick<HubRoutingInputAccount, "disabled" | "unavailable" | "cooldowns" | "weekly">,
  nowMs: number,
): boolean {
  if (account.disabled) return false;
  const hasLongGeneralCooldown = account.cooldowns.some(
    (cooldown) =>
      !(cooldown.model ?? "").toLowerCase().includes("fable") &&
      (cooldown.retryAtMs ?? 0) > nowMs + HUB_ROUTING_SHORT_COOLDOWN_MS,
  );
  if (hasLongGeneralCooldown) return false;
  if (account.unavailable && account.cooldowns.length === 0) return false;
  const week = account.weekly;
  if (week && week.resetMs > nowMs && week.usedFraction >= HUB_ROUTING_OUT_AT.claude) {
    return false;
  }
  return true;
}

function classifyWeekly(
  provider: HubRoutingProvider,
  weekly: HubRoutingWeeklyWindow | null,
  nowMs: number,
): { readonly exhausted: boolean; readonly windowRank: 0 | 1 | 2; readonly resetKey: number } {
  if (!weekly || weekly.resetMs <= nowMs) {
    return { exhausted: false, windowRank: 1, resetKey: 0 };
  }
  if (weekly.usedFraction >= HUB_ROUTING_OUT_AT[provider]) {
    return { exhausted: true, windowRank: 2, resetKey: weekly.resetMs };
  }
  return { exhausted: false, windowRank: 0, resetKey: weekly.resetMs };
}

function computeFableKeepSet(
  claudeAccounts: readonly HubRoutingInputAccount[],
  policy: Pick<HubRoutingPolicy, "fableReserve">,
  nowMs: number,
): ReadonlySet<string> {
  if (!policy.fableReserve) return new Set();
  const candidates = new Set<string>();
  for (const account of claudeAccounts) {
    if (!isOwnableExclusions(account.excludedModels)) continue;
    const week = account.weekly;
    const fableUsed = account.fableUsedFraction;
    if (week === null || fableUsed === null || fableUsed === undefined) {
      if (isNotFableExclusions(account.excludedModels)) {
        candidates.add(account.id);
      }
      continue;
    }
    if (
      week.resetMs > nowMs &&
      week.usedFraction >= FABLE_RESERVE_AT &&
      week.usedFraction < HUB_ROUTING_OUT_AT.claude &&
      fableUsed < 1.0
    ) {
      candidates.add(account.id);
    }
  }
  if (candidates.size === 0) return candidates;
  const hasSpare = claudeAccounts.some(
    (account) =>
      !candidates.has(account.id) &&
      account.excludedModels !== undefined &&
      account.excludedModels.length === 0 &&
      accountTakesNonFable(account, nowMs),
  );
  return hasSpare ? candidates : new Set();
}

export function planHubRouting(input: {
  readonly accounts: readonly HubRoutingInputAccount[];
  readonly unrouted?: readonly HubRoutingUnroutedEntry[] | undefined;
  readonly policy: Pick<HubRoutingPolicy, "tiers" | "fableReserve">;
  readonly nowMs: number;
}): HubRoutingPlan {
  const statuses: HubRoutingAccountStatus[] = [];
  const writes: HubRoutingAccountWrite[] = [];
  const warnings: string[] = [];

  for (const provider of ["claude", "codex"] as const) {
    const providerAccounts = input.accounts.filter(
      (account) => account.provider === provider && !account.disabled,
    );
    if (providerAccounts.length === 0) continue;

    const patterns = input.policy.tiers[provider];
    const annotated = providerAccounts.map((account) => {
      const tier = matchHubRoutingTier(patterns, account);
      const state = classifyWeekly(provider, account.weekly, input.nowMs);
      return { account, tier, state };
    });

    const sorted = [...annotated].sort((left, right) => {
      const availDiff = Number(left.state.exhausted) - Number(right.state.exhausted);
      if (availDiff !== 0) return availDiff;
      const tierDiff = left.tier.index - right.tier.index;
      if (tierDiff !== 0) return tierDiff;
      const windowDiff = left.state.windowRank - right.state.windowRank;
      if (windowDiff !== 0) return windowDiff;
      const resetDiff = left.state.resetKey - right.state.resetKey;
      if (resetDiff !== 0) return resetDiff;
      const prevPriorityDiff = right.account.currentPriority - left.account.currentPriority;
      if (prevPriorityDiff !== 0) return prevPriorityDiff;
      return left.account.name.localeCompare(right.account.name);
    });

    const keepSet =
      provider === "claude"
        ? computeFableKeepSet(providerAccounts, input.policy, input.nowMs)
        : new Set<string>();

    let minAssignedPriority = HUB_ROUTING_TOP_PRIORITY;
    sorted.forEach(({ account, tier, state }, index) => {
      const desiredPriority = Math.max(
        1,
        HUB_ROUTING_TOP_PRIORITY - HUB_ROUTING_PRIORITY_STEP * index,
      );
      minAssignedPriority = Math.min(minAssignedPriority, desiredPriority);

      let desiredExcludedModels: readonly string[] | null | undefined;
      if (provider === "claude" && isOwnableExclusions(account.excludedModels)) {
        const currentlyKept = isNotFableExclusions(account.excludedModels);
        const wantKept = keepSet.has(account.id);
        if (wantKept && !currentlyKept) {
          desiredExcludedModels = [...NOT_FABLE_EXCLUDED_MODELS];
        } else if (!wantKept && currentlyKept) {
          desiredExcludedModels = null;
        }
      }

      const priorityChanged = account.currentPriority !== desiredPriority;
      if (priorityChanged || desiredExcludedModels !== undefined) {
        writes.push({
          id: account.id,
          name: account.name,
          provider,
          ...(priorityChanged ? { priority: desiredPriority } : {}),
          ...(desiredExcludedModels !== undefined ? { excludedModels: desiredExcludedModels } : {}),
        });
      }

      const keptForFable =
        provider === "claude"
          ? desiredExcludedModels !== undefined
            ? desiredExcludedModels !== null
            : isNotFableExclusions(account.excludedModels)
          : false;

      statuses.push({
        id: account.id,
        provider,
        priority: desiredPriority,
        ...(tier.pattern !== null ? { matchedTier: tier.pattern } : {}),
        tierIndex: tier.index,
        keptForFable,
        exhausted: state.exhausted,
      });
    });

    const outrankingUnrouted = (input.unrouted ?? []).filter(
      (entry) => entry.provider === provider && entry.priority >= minAssignedPriority,
    );
    if (outrankingUnrouted.length > 0) {
      const names = outrankingUnrouted.map((entry) => entry.label).join(", ");
      warnings.push(
        `Unrouted ${provider} entries (${names}) have priority >= ${minAssignedPriority} and may take traffic ahead of routed logins.`,
      );
    }

    if (provider === "codex" && sorted.every((entry) => entry.state.exhausted)) {
      warnings.push(
        "All Codex logins on this hub are at 99%+ weekly use; fill-first routing will continue spending credits on the top login.",
      );
    }
  }

  return { accounts: statuses, writes, warnings };
}

export function planHubQuickUnkeep(
  claudeAccounts: readonly HubRoutingInputAccount[],
  nowMs: number,
): readonly Pick<HubRoutingInputAccount, "id" | "name">[] {
  const active = claudeAccounts.filter((account) => !account.disabled);
  const kept = active.filter((account) => isNotFableExclusions(account.excludedModels));
  if (kept.length === 0) return [];
  const hasSpare = active.some(
    (account) =>
      account.excludedModels !== undefined &&
      account.excludedModels.length === 0 &&
      accountTakesNonFable(account, nowMs),
  );
  if (hasSpare) return [];
  return kept.map(({ id, name }) => ({ id, name }));
}

export function planHubReleaseAllKeeps(
  claudeAccounts: readonly HubRoutingInputAccount[],
): readonly Pick<HubRoutingInputAccount, "id" | "name">[] {
  return claudeAccounts
    .filter((account) => !account.disabled && isNotFableExclusions(account.excludedModels))
    .map(({ id, name }) => ({ id, name }));
}
