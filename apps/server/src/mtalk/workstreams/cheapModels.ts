import {
  type ModelSelection,
  isProviderAvailable,
  isProviderTextGenerationCapable,
  resolveProjectProviderInstanceEnabled,
  type ServerProvider,
  type ServerSettings,
  type WorkstreamStatus,
  type SourceControlProviderAuth,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";

type Candidate = NonNullable<WorkstreamStatus["models"]>[number];

// Only a known plan and a small, first-party model qualify for unattended work.
// An API key, custom endpoint or unknown billing arrangement always requires a pick.
function planModel(p: ServerProvider, slug: string) {
  if (p.auth.endpoint || p.auth.subscriptionSharing) return false;
  const type = p.auth.type?.toLowerCase();
  if (p.driver === "codex")
    return type === "chatgpt" && /^gpt-[\d.]+-(?:nano|mini|luna)$/.test(slug);
  if (p.driver === "claudeAgent")
    return (
      ["pro", "max", "team", "enterprise"].includes(type ?? "") &&
      /^claude-haiku-[\d-]+$/.test(slug)
    );
  return (
    p.driver === "antigravity" &&
    type === "oauth-personal" &&
    /^gemini-[\d.]+-(?:hydrogen|flash(?:-lite)?)$/.test(slug)
  );
}

export function modelKey(selection: ModelSelection) {
  return JSON.stringify([selection.instanceId, selection.model]);
}

export function cheapModelStatus(
  providers: readonly ServerProvider[],
  settings: ServerSettings,
  now: number,
  retryAt?: ReadonlyMap<string, number>,
): Omit<WorkstreamStatus, "placements" | "accounts"> {
  const saved = settings.workstreamModelSelection;
  const mode = saved === "manual" ? "manual" : saved ? "pinned" : "auto";
  const models: Candidate[] = [];
  const seen = new Set<string>();
  for (const p of providers) {
    // These drivers implement generateWorkstreamJson as an unsupported operation.
    if (
      !p.enabled ||
      !p.installed ||
      p.status === "disabled" ||
      p.auth.status !== "authenticated" ||
      !resolveProjectProviderInstanceEnabled(settings, null, p.instanceId) ||
      !isProviderTextGenerationCapable(p) ||
      ["kiro", "fx", "muse"].includes(p.driver)
    )
      continue;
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
      const window = exhaustedUsageWindow(p, now, m.slug);
      const retry = retryAt?.get(key) ?? 0;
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
        reason: window ? "quota" : unavailable ? "unavailable" : retry > now ? "retry" : null,
        unavailableUntil: window
          ? window.resetsAt && Number.isFinite(Date.parse(window.resetsAt))
            ? window.resetsAt
            : null
          : !unavailable && retry > now
            ? DateTime.formatIso(DateTime.makeUnsafe(retry))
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
  // Rank before checking quota. Hitting a limit never moves work to another account.
  models.sort(
    (a, b) =>
      Number(b.economical) - Number(a.economical) ||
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
      ? models.find((m) => m.economical)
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
