// oxlint-disable effecttsgo/global-date -- Retry-window arithmetic operates on local wall-clock dates.
import type { OrchestrationV2ProviderFailure, OverloadRetryWindow } from "@t3tools/contracts";

export const OVERLOAD_RETRY_DELAYS_MS = [60_000, 120_000, 300_000, 600_000, 900_000] as const;
export const OVERLOAD_RETRY_MAX_ATTEMPTS = OVERLOAD_RETRY_DELAYS_MS.length;

export function isProviderOverloadFailure(
  failure:
    | Pick<OrchestrationV2ProviderFailure, "class" | "code" | "recoveryKind">
    | null
    | undefined,
): boolean {
  if (failure?.class !== "provider_error") return false;
  return (
    failure.recoveryKind === "provider_overload" ||
    failure.code === "serverOverloaded" ||
    failure.code === "api_error_529"
  );
}

function minutes(value: string): number {
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}

export function overloadRetryWindowContains(now: Date, window: OverloadRetryWindow): boolean {
  const start = minutes(window.start);
  const end = minutes(window.end);
  const current = now.getHours() * 60 + now.getMinutes();
  if (start === end) return true;
  return start < end ? current >= start && current < end : current >= start || current < end;
}

export function nextOverloadRetryAt(
  failedAtMs: number,
  attempt: number,
  window: OverloadRetryWindow,
): number {
  const delay =
    OVERLOAD_RETRY_DELAYS_MS[Math.max(0, Math.min(attempt - 1, OVERLOAD_RETRY_MAX_ATTEMPTS - 1))]!;
  const candidate = new Date(failedAtMs + delay);
  if (overloadRetryWindowContains(candidate, window)) return candidate.getTime();
  const start = minutes(window.start);
  const next = new Date(candidate);
  next.setHours(Math.floor(start / 60), start % 60, 0, 0);
  if (next.getTime() <= candidate.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime();
}

export function scheduledOverloadRetryAt(
  failedAtMs: number,
  attempt: number,
  window: OverloadRetryWindow,
  jitterMs: number,
): number {
  const retryAt = nextOverloadRetryAt(failedAtMs, attempt, window);
  const jittered = retryAt + Math.max(0, jitterMs);
  if (overloadRetryWindowContains(new Date(jittered), window)) return jittered;
  const start = minutes(window.start);
  const next = new Date(retryAt);
  next.setHours(Math.floor(start / 60), start % 60, 0, 0);
  if (next.getTime() <= retryAt) next.setDate(next.getDate() + 1);
  return next.getTime();
}

export function overloadRetryJitterMs(runId: string): number {
  let hash = 2166136261;
  for (const char of runId) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return (hash >>> 0) % 30_000;
}
