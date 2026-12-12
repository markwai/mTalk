import type {
  HubAccount,
  HubAccountCapabilities,
  ServerProviderUsageWindow,
  UsageLimitSourceAccount,
} from "@t3tools/contracts";
import { isPastReset } from "@t3tools/shared/usageLimits";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { hubAccountName, hubCooldownCurrent } from "./hubAccounts.ts";
import { usageRowLimits, usageRowStatus, type UsageAccountRow } from "./rows.ts";

export type UsageAccountSortKey = "priority" | "recent" | "name" | "usage" | "reset" | "status";
export type SortDirection = "asc" | "desc";

export interface AccountFeatureBadge {
  readonly id: string;
  readonly label: string;
  readonly tone: "neutral" | "accent" | "warning";
}

function primaryWindowFromList(
  windows: readonly ServerProviderUsageWindow[],
): ServerProviderUsageWindow | null {
  const nonSpend = windows.filter((window) => window.kind !== "monthly");
  const weekly = nonSpend.find((window) => window.kind === "weekly");
  return weekly ?? nonSpend[0] ?? windows[0] ?? null;
}

function nextResetFromList(
  windows: readonly ServerProviderUsageWindow[],
  nowMs: number,
): number | null {
  const nonSpend = windows.filter((window) => window.kind !== "monthly");
  const candidates = nonSpend.length > 0 ? nonSpend : windows;
  let earliest: number | null = null;
  for (const window of candidates) {
    if (!window.resetsAt) continue;
    const parsed = Date.parse(window.resetsAt);
    if (!Number.isFinite(parsed) || parsed <= nowMs) continue;
    if (earliest === null || parsed < earliest) {
      earliest = parsed;
    }
  }
  return earliest;
}

export function accountRemainingPercent(row: UsageAccountRow, nowMs: number): number | null {
  const window = primaryWindowFromList(usageRowLimits(row, nowMs).windows);
  if (!window) return null;
  if (isPastReset(window, nowMs)) return 100;
  return Math.max(0, Math.min(100, Math.round(100 - window.usedPercent)));
}

export function accountNextResetMs(row: UsageAccountRow, nowMs: number): number | null {
  return nextResetFromList(usageRowLimits(row, nowMs).windows, nowMs);
}

export function accountCreatedAtMs(row: UsageAccountRow): number | null {
  const raw = row.state?.createdAt;
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function accountDisplayName(row: UsageAccountRow): string {
  return (row.state?.email ?? row.account?.email ?? row.name).toLowerCase();
}

function accountStatusRank(row: UsageAccountRow, nowMs: number): number {
  const state = row.state;
  if (state?.disabled) return 4;
  const status = usageRowStatus(row);
  if (status === "error") return 3;
  if (status === "unavailable" || status === "attention") return 2;
  if (state?.cooldownUntil && Date.parse(state.cooldownUntil) > nowMs) return 1;
  return 0;
}

export function defaultSortDirection(key: UsageAccountSortKey): SortDirection {
  switch (key) {
    case "priority":
    case "recent":
    case "usage":
      return "desc";
    case "name":
    case "reset":
    case "status":
      return "asc";
  }
}

export function sortUsageAccountRows(
  rows: readonly UsageAccountRow[],
  sortKey: UsageAccountSortKey,
  direction: SortDirection,
  nowMs: number,
): readonly UsageAccountRow[] {
  const factor = direction === "asc" ? 1 : -1;
  return [...rows].sort((left, right) => {
    let diff = 0;
    switch (sortKey) {
      case "priority": {
        const leftDisabled = Number(left.state?.disabled === true);
        const rightDisabled = Number(right.state?.disabled === true);
        if (leftDisabled !== rightDisabled) return leftDisabled - rightDisabled;
        const lp = left.state?.priority ?? Number.NEGATIVE_INFINITY;
        const rp = right.state?.priority ?? Number.NEGATIVE_INFINITY;
        diff = (lp - rp) * factor;
        break;
      }
      case "recent": {
        const lt = accountCreatedAtMs(left);
        const rt = accountCreatedAtMs(right);
        if (lt === null && rt !== null) return 1;
        if (lt !== null && rt === null) return -1;
        if (lt !== null && rt !== null) diff = (lt - rt) * factor;
        break;
      }
      case "name": {
        diff = accountDisplayName(left).localeCompare(accountDisplayName(right)) * factor;
        break;
      }
      case "usage": {
        const lu = accountRemainingPercent(left, nowMs);
        const ru = accountRemainingPercent(right, nowMs);
        if (lu === null && ru !== null) return 1;
        if (lu !== null && ru === null) return -1;
        if (lu !== null && ru !== null) diff = (lu - ru) * factor;
        break;
      }
      case "reset": {
        const lr = accountNextResetMs(left, nowMs);
        const rr = accountNextResetMs(right, nowMs);
        if (lr === null && rr !== null) return 1;
        if (lr !== null && rr === null) return -1;
        if (lr !== null && rr !== null) diff = (lr - rr) * factor;
        break;
      }
      case "status": {
        diff = (accountStatusRank(left, nowMs) - accountStatusRank(right, nowMs)) * factor;
        break;
      }
    }
    if (diff !== 0) return diff;
    return accountDisplayName(left).localeCompare(accountDisplayName(right));
  });
}

export function summarizeAccountCapabilities(
  input: {
    readonly capabilities?: HubAccountCapabilities | undefined;
    readonly routedModels?: readonly string[] | undefined;
    readonly keptForFable?: boolean | undefined;
  },
  resolve: M = mFallback,
): readonly AccountFeatureBadge[] {
  const badges: AccountFeatureBadge[] = [];
  const models = new Set<string>(
    input.capabilities !== undefined ? input.capabilities.models : (input.routedModels ?? []),
  );

  if (input.keptForFable) {
    badges.push({ id: "fable-keep", label: resolve(msg("Kept for Fable")), tone: "warning" });
  }

  const elevatedCyber = (input.capabilities?.cyberAccess ?? []).filter(
    (program) => program.toLowerCase() !== "standard",
  );
  if (elevatedCyber.length > 0) {
    badges.push({
      id: "cyber",
      label: resolve(msg`Cyber: ${{ programs: elevatedCyber.join(", ") }}`),
      tone: "accent",
    });
  }

  if (
    input.capabilities?.daybreak &&
    input.capabilities.daybreak !== "unavailable_for_model" &&
    input.capabilities.daybreak !== "enrollment_required"
  ) {
    badges.push({
      id: "daybreak",
      label: resolve(msg`Daybreak: ${{ status: input.capabilities.daybreak }}`),
      tone: "accent",
    });
  }

  const speedTiers = new Set(
    (input.capabilities?.speedTiers ?? []).map((tier) => tier.toLowerCase()),
  );
  if (speedTiers.has("ultrafast")) {
    badges.push({ id: "ultrafast", label: resolve(msg("Ultrafast")), tone: "accent" });
  } else if (speedTiers.has("fast") || speedTiers.has("priority")) {
    badges.push({ id: "fast", label: resolve(msg("Fast")), tone: "neutral" });
  }

  const modelList = [...models];
  if (modelList.some((slug) => slug === "gpt-6.3-astra")) {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- model brand name stays English
    badges.push({ id: "astra-6.3", label: "Astra 6.3", tone: "neutral" });
  }
  if (modelList.some((slug) => slug.includes("fable"))) {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- model brand name stays English
    badges.push({ id: "fable", label: "Fable", tone: "neutral" });
  }

  return badges;
}

function expectedDriverForHubProvider(provider: string): string | null {
  if (provider === "claude") return "claudeAgent";
  if (provider === "codex") return "codex";
  if (provider === "xai") return "grok";
  if (provider === "antigravity") return "antigravity";
  return null;
}

/** Joins live hub account metadata to a cached quota reading only when driver, email, and workspace match. */
export function matchHubSourceAccount(
  account: HubAccount,
  sourceAccounts: readonly UsageLimitSourceAccount[] | undefined,
): UsageLimitSourceAccount | undefined {
  if (!sourceAccounts || account.disabled) return undefined;
  const expectedDriver = expectedDriverForHubProvider(account.provider);
  if (!expectedDriver) return undefined;
  const candidate = sourceAccounts.find((entry) => entry.id === account.id);
  if (!candidate) return undefined;
  if (candidate.driver !== expectedDriver) return undefined;
  const accountEmail = account.email?.trim().toLowerCase() || undefined;
  const candidateEmail = candidate.email?.trim().toLowerCase() || undefined;
  const accountWorkspace = (account.workspaceId ?? account.state?.workspaceId)?.trim() || undefined;
  const candidateWorkspace = candidate.workspaceId?.trim() || undefined;
  // Require at least one affirmative identity field so reused filenames without email/workspace cannot cross logins.
  if (accountEmail === undefined && accountWorkspace === undefined) return undefined;
  if (accountEmail !== candidateEmail) return undefined;
  if (accountWorkspace !== candidateWorkspace) return undefined;
  return candidate;
}

export function hubAccountRemainingPercent(
  account: HubAccount,
  sourceAccount: UsageLimitSourceAccount | undefined,
  nowMs: number,
): number | null {
  if (account.disabled) return null;
  const windows = sourceAccount?.usageLimits.windows ?? [];
  const window = primaryWindowFromList(windows);
  if (!window) return null;
  if (isPastReset(window, nowMs)) return 100;
  return Math.max(0, Math.min(100, Math.round(100 - window.usedPercent)));
}

export function hubAccountNextResetMs(
  account: HubAccount,
  sourceAccount: UsageLimitSourceAccount | undefined,
  nowMs: number,
): number | null {
  if (account.disabled) return null;
  return nextResetFromList(sourceAccount?.usageLimits.windows ?? [], nowMs);
}

export function sortHubAccounts(
  accounts: readonly HubAccount[],
  sourceAccounts: readonly UsageLimitSourceAccount[] | undefined,
  sortKey: UsageAccountSortKey,
  direction: SortDirection,
  nowMs: number,
): readonly HubAccount[] {
  const factor = direction === "asc" ? 1 : -1;
  return [...accounts].sort((left, right) => {
    let diff = 0;
    switch (sortKey) {
      case "priority": {
        const ld = Number(left.disabled);
        const rd = Number(right.disabled);
        if (ld !== rd) return ld - rd;
        const lp = left.state?.priority ?? Number.NEGATIVE_INFINITY;
        const rp = right.state?.priority ?? Number.NEGATIVE_INFINITY;
        diff = (lp - rp) * factor;
        break;
      }
      case "recent": {
        const lt = left.createdAt ? Date.parse(left.createdAt) : Number.NaN;
        const rt = right.createdAt ? Date.parse(right.createdAt) : Number.NaN;
        const lValid = Number.isFinite(lt);
        const rValid = Number.isFinite(rt);
        if (!lValid && rValid) return 1;
        if (lValid && !rValid) return -1;
        if (lValid && rValid) diff = (lt - rt) * factor;
        break;
      }
      case "name": {
        diff =
          hubAccountName(left).toLowerCase().localeCompare(hubAccountName(right).toLowerCase()) *
          factor;
        break;
      }
      case "usage": {
        const lu = hubAccountRemainingPercent(
          left,
          matchHubSourceAccount(left, sourceAccounts),
          nowMs,
        );
        const ru = hubAccountRemainingPercent(
          right,
          matchHubSourceAccount(right, sourceAccounts),
          nowMs,
        );
        if (lu === null && ru !== null) return 1;
        if (lu !== null && ru === null) return -1;
        if (lu !== null && ru !== null) diff = (lu - ru) * factor;
        break;
      }
      case "reset": {
        const lr = hubAccountNextResetMs(left, matchHubSourceAccount(left, sourceAccounts), nowMs);
        const rr = hubAccountNextResetMs(
          right,
          matchHubSourceAccount(right, sourceAccounts),
          nowMs,
        );
        if (lr === null && rr !== null) return 1;
        if (lr !== null && rr === null) return -1;
        if (lr !== null && rr !== null) diff = (lr - rr) * factor;
        break;
      }
      case "status": {
        const rank = (account: HubAccount) => {
          if (account.disabled) return 3;
          if (account.error) return 2;
          if (hubCooldownCurrent(account, nowMs)) return 1;
          return 0;
        };
        diff = (rank(left) - rank(right)) * factor;
        break;
      }
    }
    if (diff !== 0) return diff;
    return hubAccountName(left).toLowerCase().localeCompare(hubAccountName(right).toLowerCase());
  });
}
