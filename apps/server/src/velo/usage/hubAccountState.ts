import { codexPlanLabel } from "../../provider/CodexProvider.ts";
import type { UsageHubAccountState } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as DateTime from "effect/DateTime";

const Quota = Schema.Struct({
  observed_at: Schema.optional(Schema.String),
  signals: Schema.Record(Schema.String, Schema.String),
});
const decodeQuota = Schema.decodeUnknownOption(Quota);

export const hubAuthFileFields = {
  created_at: Schema.optional(Schema.Unknown),
  success: Schema.optional(Schema.Unknown),
  failed: Schema.optional(Schema.Unknown),
  priority: Schema.optional(Schema.Unknown),
  status: Schema.optional(Schema.Unknown),
  status_message: Schema.optional(Schema.Unknown),
  unavailable: Schema.optional(Schema.Unknown),
  cooldowns: Schema.optional(Schema.Unknown),
  quota: Schema.optional(Schema.Unknown),
  model_quotas: Schema.optional(Schema.Unknown),
};
const StateInput = Schema.Struct({
  id: Schema.String,
  provider: Schema.String,
  email: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
  id_token: Schema.optional(
    Schema.Struct({
      chatgpt_account_id: Schema.optional(Schema.String),
      plan_type: Schema.optional(Schema.String),
      chatgpt_plan_type: Schema.optional(Schema.String),
    }),
  ),
  ...hubAuthFileFields,
});

const epoch = (value: string | undefined) => {
  const n = Number(value);
  return value && Number.isFinite(n) && n > 0 && n < 8640000000000
    ? DateTime.formatIso(DateTime.makeUnsafe(n * 1000))
    : undefined;
};

function quotaWindows(quota: typeof Quota.Type, prefix: string) {
  const signals = new Map(Object.entries(quota.signals).map(([k, v]) => [k.toLowerCase(), v]));
  const windows: UsageHubAccountState["windows"][number][] = [];
  const add = (
    id: string,
    label: string,
    raw: string | undefined,
    reset: string | undefined,
    fraction = false,
  ) => {
    if (raw === undefined || !Number.isFinite(Number(raw))) return;
    const resetsAt = epoch(reset);
    windows.push({
      id: `${prefix}:${id}`,
      label,
      kind: label.includes("Weekly") ? "weekly" : label === "5-hour" ? "session" : "other",
      usedPercent: Math.min(100, Math.max(0, Number(raw) * (fraction ? 100 : 1))),
      ...(resetsAt ? { resetsAt } : {}),
    });
  };
  for (const [key, label] of [
    ["5h", "5-hour"],
    ["7d", "Weekly"],
  ]) {
    add(
      key!,
      label!,
      signals.get(`anthropic-ratelimit-unified-${key}-utilization`),
      signals.get(`anthropic-ratelimit-unified-${key}-reset`),
      true,
    );
  }
  for (const key of ["primary", "secondary"]) {
    const minutes = Number(signals.get(`x-codex-${key}-window-minutes`));
    if (minutes === 0) continue;
    add(
      minutes === 10080 ? "weekly" : key,
      minutes === 10080 ? "Weekly" : minutes === 300 ? "5-hour" : key,
      signals.get(`x-codex-${key}-used-percent`),
      signals.get(`x-codex-${key}-reset-at`),
    );
  }
  return windows;
}

// Unknown cooldown payloads must not invalidate account readings.
export function cooldownEnd(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const ends: string[] = [];
  for (const [key, entry] of Object.entries(value)) {
    if (/^(until|ends_at|expires_at|next_retry_at|retry_at)$/i.test(key)) {
      const parsed = typeof entry === "string" ? Date.parse(entry) : NaN;
      if (Number.isFinite(parsed)) ends.push(DateTime.formatIso(DateTime.makeUnsafe(parsed)));
    } else if (typeof entry === "object") {
      const end = cooldownEnd(entry);
      if (end) ends.push(end);
    }
  }
  return ends.toSorted().at(-1);
}

function sortedQuotaCandidates(
  quotaRaw: unknown,
  modelQuotasRaw: unknown,
): ReadonlyArray<typeof Quota.Type> {
  const candidates: Array<{ readonly quota: typeof Quota.Type; readonly observedMs: number }> = [];
  const push = (raw: unknown) => {
    const parsed = Option.getOrUndefined(decodeQuota(raw));
    if (!parsed || Object.keys(parsed.signals).length === 0) return;
    const ms = parsed.observed_at ? Date.parse(parsed.observed_at) : Number.NEGATIVE_INFINITY;
    candidates.push({
      quota: parsed,
      observedMs: Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY,
    });
  };
  push(quotaRaw);
  if (modelQuotasRaw && typeof modelQuotasRaw === "object" && !Array.isArray(modelQuotasRaw)) {
    for (const value of Object.values(modelQuotasRaw)) {
      push(value);
    }
  }
  candidates.sort((left, right) => right.observedMs - left.observedMs);
  return candidates.map((entry) => entry.quota);
}

const MIN_WEEKLY_WINDOW_MINUTES = 24 * 60;

function extractWeeklyFromQuota(
  quota: typeof Quota.Type,
): { readonly resetMs: number; readonly usedFraction: number } | null {
  const signals = new Map(Object.entries(quota.signals).map(([k, v]) => [k.toLowerCase(), v]));
  const claudeReset = Number(signals.get("anthropic-ratelimit-unified-7d-reset"));
  if (Number.isFinite(claudeReset) && claudeReset > 0) {
    const util = Number(signals.get("anthropic-ratelimit-unified-7d-utilization") ?? 0);
    return {
      resetMs: claudeReset * 1000,
      usedFraction: Number.isFinite(util) ? Math.min(1, Math.max(0, util)) : 0,
    };
  }
  const codexWindows: Array<{ minutes: number; resetMs: number; usedFraction: number }> = [];
  for (const key of ["primary", "secondary"]) {
    const minutes = Number(signals.get(`x-codex-${key}-window-minutes`) ?? 0);
    const resetSec = Number(signals.get(`x-codex-${key}-reset-at`));
    if (minutes >= MIN_WEEKLY_WINDOW_MINUTES && Number.isFinite(resetSec) && resetSec > 0) {
      const usedPct = Number(signals.get(`x-codex-${key}-used-percent`) ?? 0);
      codexWindows.push({
        minutes,
        resetMs: resetSec * 1000,
        usedFraction: Number.isFinite(usedPct) ? Math.min(1, Math.max(0, usedPct / 100)) : 0,
      });
    }
  }
  if (codexWindows.length === 0) return null;
  const longest = codexWindows.reduce((best, entry) =>
    entry.minutes > best.minutes ? entry : best,
  );
  return { resetMs: longest.resetMs, usedFraction: longest.usedFraction };
}

export function extractWeeklyFromAuthFile(account: {
  readonly quota?: unknown;
  readonly model_quotas?: unknown;
}): { readonly resetMs: number; readonly usedFraction: number } | null {
  for (const quota of sortedQuotaCandidates(account.quota, account.model_quotas)) {
    const weekly = extractWeeklyFromQuota(quota);
    if (weekly !== null) return weekly;
  }
  return null;
}

export function hubAccountState(
  account: typeof StateInput.Type,
  now = 0,
): UsageHubAccountState | undefined {
  const driver =
    account.provider === "claude"
      ? "claudeAgent"
      : account.provider === "codex"
        ? "codex"
        : undefined;
  if (!driver) return;
  const quota = Option.getOrUndefined(decodeQuota(account.quota));
  const signals = quota?.signals;
  const cooldownUntil = cooldownEnd(account.cooldowns);
  const observedAt = DateTime.make(quota?.observed_at ?? "");
  const createdAt =
    typeof account.created_at === "string" ? DateTime.make(account.created_at) : Option.none();
  const planType =
    signals?.["X-Codex-Plan-Type"] ??
    account.id_token?.plan_type ??
    account.id_token?.chatgpt_plan_type;
  const plan = driver === "codex" ? codexPlanLabel(planType) : planType;
  const numeric = (value: unknown) => {
    const n =
      typeof value === "number"
        ? value
        : typeof value === "string" && value.trim()
          ? Number(value)
          : NaN;
    return Number.isFinite(n) ? n : undefined;
  };
  const text = (value: unknown) =>
    typeof value === "string" && value.trim() ? value.trim() : undefined;
  const current = (window: UsageHubAccountState["windows"][number]) =>
    !window.resetsAt || Date.parse(window.resetsAt) > now;
  const accountWindows = (
    quota && Option.isSome(observedAt) ? quotaWindows(quota, "quota") : []
  ).filter(current);
  return {
    id: account.id,
    driver,
    ...(account.email ? { email: account.email } : {}),
    ...(account.id_token?.chatgpt_account_id?.trim()
      ? { workspaceId: account.id_token.chatgpt_account_id.trim() }
      : {}),
    ...(plan ? { plan } : driver === "claudeAgent" ? { plan: "Claude Subscription" } : {}),
    ...(Option.isSome(createdAt) ? { createdAt: DateTime.formatIso(createdAt.value) } : {}),
    disabled: account.disabled ?? false,
    priority: numeric(account.priority) ?? 0,
    success: numeric(account.success),
    failed: numeric(account.failed),
    status: text(account.status),
    statusMessage: text(account.status_message),
    unavailable: account.unavailable === true,
    ...(cooldownUntil ? { cooldownUntil } : {}),
    ...(Option.isSome(observedAt) ? { observedAt: DateTime.formatIso(observedAt.value) } : {}),
    ...(signals?.["X-Codex-Credits-Balance"]
      ? { creditBalance: signals["X-Codex-Credits-Balance"] }
      : {}),
    windows: accountWindows,
  };
}

// Only the provider's error payload is exposed; auth-files and management responses may hold tokens.
export function providerErrorText(body: string): string | undefined {
  try {
    const decoded: unknown = JSON.parse(body);
    if (!decoded || typeof decoded !== "object" || !("error" in decoded)) return;
    const error = decoded.error;
    if (typeof error === "string") return error;
    if (!error || typeof error !== "object") return;
    const safe = Object.fromEntries(
      Object.entries(error).filter(
        ([key, value]) =>
          ["type", "message", "code", "param"].includes(key) &&
          (typeof value === "string" || value === null),
      ),
    );
    return Object.keys(safe).length ? JSON.stringify({ error: safe }, null, 2) : undefined;
  } catch {
    return undefined;
  }
}
