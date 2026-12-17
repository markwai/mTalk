import {
  type ModelSelection,
  type PodOrganizerModel,
  type PodOrganizerStatus,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type ServerSettings,
  type SourceControlProviderAuth,
  isProviderAvailable,
  isProviderTextGenerationCapable,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { windowLimitsModel } from "../../provider/claudeUsageLimits.ts";

// ACP Registry can silently fall back to its default. OpenCode can dispatch to v1,
// which allows file reads in the server's data directory even for text generation.
const podOrganizerDrivers = new Set(["codex", "claudeAgent", "antigravity", "pi", "cursor"]);

const paidClaudePlans = new Set([
  "pro",
  "max",
  "maxplan",
  "max5",
  "max20",
  "team",
  "enterprise",
  "claudeprosubscription",
  "claudemaxsubscription",
  "claudemax5xsubscription",
  "claudemax20xsubscription",
  "claudeteamsubscription",
  "claudeenterprisesubscription",
]);

function planModel(p: ServerProvider, slug: string): boolean {
  if (p.auth.endpoint || p.auth.subscriptionSharing) return false;
  const type = p.auth.type?.toLowerCase();
  if (p.driver === "codex")
    return (
      type === "chatgpt" &&
      p.usageLimits !== undefined &&
      !p.usageLimits.unavailable &&
      !p.usageLimits.needsUsageAccess &&
      p.usageLimits.windows.some(({ id }) => id === "primary" || id === "secondary") &&
      /^gpt-[\d.]+-(?:nano|mini|luna)$/.test(slug)
    );
  if (p.driver === "claudeAgent")
    return (
      paidClaudePlans.has(type?.replace(/[\s_-]+/g, "") ?? "") && /^claude-haiku-[\d-]+$/.test(slug)
    );
  return (
    p.driver === "antigravity" &&
    type === "oauth-personal" &&
    /^gemini-[\d.]+-(?:hydrogen|flash(?:-lite|-high|-medium|-low)?)$/.test(slug)
  );
}

export function modelKey(selection: ModelSelection): string {
  return JSON.stringify([selection.instanceId, selection.model]);
}

function resetTime(window: ServerProviderUsageWindow): number {
  const at = Date.parse(window.resetsAt ?? "");
  return Number.isFinite(at) ? at : Infinity;
}

function quotaWindow(provider: ServerProvider, now: number, model: string) {
  const limits = provider.usageLimits;
  if (!limits?.windows.some((window) => window.usedPercent >= 100)) return undefined;
  const windows = limits.windows
    .filter((window) => provider.driver !== "claudeAgent" || windowLimitsModel(window, model))
    .sort((a, b) => resetTime(b) - resetTime(a));
  return exhaustedUsageWindow({ ...provider, usageLimits: { ...limits, windows } }, now, model);
}

export function cheapModelStatus(
  providers: readonly ServerProvider[],
  settings: ServerSettings,
  now: number,
  retryAt?: ReadonlyMap<string, number>,
): Omit<PodOrganizerStatus, "accounts" | "lastRunAt"> {
  const saved = settings.workstreamModelSelection;
  const mode = saved === "manual" ? "manual" : saved ? "pinned" : "auto";
  const models: PodOrganizerModel[] = [];
  const priority = new Map<ServerProvider["instanceId"], number>();
  const seen = new Set<string>();
  for (const p of providers) {
    if (
      !podOrganizerDrivers.has(p.driver) ||
      !p.enabled ||
      !p.installed ||
      p.status === "disabled" ||
      p.auth.status !== "authenticated" ||
      !resolveProjectProviderInstanceEnabled(settings, null, p.instanceId) ||
      !isProviderTextGenerationCapable(p)
    )
      continue;
    priority.set(p.instanceId, p.driver === "codex" ? 0 : p.driver === "claudeAgent" ? 1 : 2);
    for (const m of p.models) {
      if (m.supportsTextGeneration === false || /^(?:auto|default)$/i.test(m.slug)) continue;
      const selection = { instanceId: p.instanceId, model: m.slug };
      const key = modelKey(selection);
      if (
        seen.has(key) ||
        settings.providerModelPreferences?.[p.instanceId]?.hiddenModels.includes(m.slug)
      )
        continue;
      seen.add(key);
      const window = quotaWindow(p, now, m.slug);
      const retry = retryAt?.get(key) ?? 0;
      const resumeAt = window ? Math.max(resetTime(window), retry) : retry;
      const unavailable =
        p.status === "error" ||
        !isProviderAvailable(p) ||
        p.modelsRetained ||
        p.subProviders?.some(
          (backend) => backend.name === m.subProvider && backend.unavailableReason,
        );
      const rates = Object.hasOwn(settings.usagePriceOverrides, m.slug)
        ? settings.usagePriceOverrides[m.slug]
        : undefined;
      models.push({
        selection,
        label: m.name,
        provider: p.displayName ?? p.instanceId,
        economical: !m.isCustom && !m.isLegacy && planModel(p, m.slug),
        reason: window ? "quota" : retry > now ? "retry" : unavailable ? "unavailable" : null,
        unavailableUntil:
          resumeAt > now && Number.isFinite(resumeAt)
            ? DateTime.formatIso(DateTime.makeUnsafe(resumeAt))
            : null,
        ...(rates
          ? {
              rates: {
                input: rates.inputCostPerMillionTokens,
                output: rates.outputCostPerMillionTokens,
              },
            }
          : {}),
      });
    }
  }
  const rank = (m: PodOrganizerModel) => (m.economical ? priority.get(m.selection.instanceId)! : 3);
  models.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (a.selection.instanceId < b.selection.instanceId
        ? -1
        : a.selection.instanceId > b.selection.instanceId
          ? 1
          : 0),
  );
  const pinned = saved && saved !== "manual" ? saved : null;
  const choice = pinned
    ? models.find((m) => modelKey(m.selection) === modelKey(pinned))
    : mode === "auto"
      ? (models.find((m) => m.economical && m.reason === null) ??
        models.find((m) => m.economical && m.reason !== "unavailable") ??
        models.find((m) => m.economical))
      : undefined;
  return {
    mode,
    models,
    state: choice ? (choice.reason ? "paused" : "ready") : pinned ? "paused" : "unconfigured",
    selection: choice?.selection ?? pinned,
    model: choice?.label ?? pinned?.model ?? null,
    unavailableUntil: choice?.unavailableUntil ?? null,
  };
}

export function signedInAccounts(auths: readonly SourceControlProviderAuth[]) {
  return [
    ...new Set(
      auths
        .flatMap((auth) => [
          ...(auth.accounts?.filter((a) => a.authenticated).map((a) => `${a.host}/${a.account}`) ??
            []),
          ...(auth.status === "authenticated" &&
          Option.isSome(auth.host) &&
          Option.isSome(auth.account)
            ? [`${auth.host.value}/${auth.account.value}`]
            : []),
        ])
        .map((account) => account.toLowerCase()),
    ),
  ];
}
