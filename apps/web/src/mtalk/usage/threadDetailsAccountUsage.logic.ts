import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import { resetCountdown } from "@t3tools/shared/usageLimits";

/** Spend caps (Claude's monthly spend, Codex's credit limit) are not quotas, so they get no bar. */
export function isSpendWindow(window: ServerProviderUsageWindow) {
  return window.kind === "monthly" && window.windowDurationMins === undefined;
}

export interface LabelledWindow {
  readonly window: ServerProviderUsageWindow;
  readonly label: string;
}

export interface WindowGroup {
  /** A heading over the group, such as "Gemini Models"; null when labels alone tell windows apart. */
  readonly heading: string | null;
  readonly windows: readonly LabelledWindow[];
}

const WINDOW_WORD = /^(session|weekly|monthly|daily|\d+-hour)$/i;

/**
 * The macOS sidebar's short labels: 5h, wk, or mo by window length. When two windows would share a
 * label, the one named for a model ("Weekly · Fable") shows that name. When those names repeat too
 * (Antigravity's model groups each have a 5-hour and a weekly window), the windows are grouped
 * under their name and keep their short labels.
 */
export function labelWindows(windows: readonly ServerProviderUsageWindow[]): WindowGroup[] {
  const bases = windows.map(baseLabel);
  const qualifiers = windows.map(qualifierOf);
  if (new Set(bases).size === bases.length) {
    return [{ heading: null, windows: windows.map((window, i) => ({ window, label: bases[i]! })) }];
  }
  const swapped = windows.map((_, i) =>
    bases.filter((base) => base === bases[i]).length > 1 && qualifiers[i]
      ? qualifiers[i]!.split(/\s+/)[0]!
      : bases[i]!,
  );
  if (new Set(swapped).size === swapped.length) {
    return [
      { heading: null, windows: windows.map((window, i) => ({ window, label: swapped[i]! })) },
    ];
  }
  const groups = new Map<string | null, LabelledWindow[]>();
  windows.forEach((window, i) => {
    const heading = qualifiers[i] ?? null;
    groups.set(heading, [...(groups.get(heading) ?? []), { window, label: bases[i]! }]);
  });
  return [...groups].map(([heading, grouped]) => ({ heading, windows: grouped }));
}

function qualifierOf(window: ServerProviderUsageWindow) {
  return (
    window.label
      .split(" · ")
      .map((part) => part.trim())
      .find((part) => part && !WINDOW_WORD.test(part)) ?? null
  );
}

function baseLabel(window: ServerProviderUsageWindow) {
  const minutes = window.windowDurationMins;
  if (minutes !== undefined && minutes > 0) {
    const hours = Math.round(minutes / 60);
    return hours === 168 ? "wk" : hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
  }
  if (window.kind === "session") return "5h";
  if (window.kind === "weekly") return "wk";
  if (window.kind === "monthly") return "mo";
  return window.label;
}

/** The sidebar's countdown: 36m, 2h05, 3d4h. Its tooltip carries the translated sentence. */
export function compactCountdown(window: ServerProviderUsageWindow, now: number) {
  const countdown = resetCountdown(window, now);
  if (countdown === null) return null;
  if (countdown.kind !== "in") return "0m";
  const minutes = Math.floor(countdown.ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h${String(minutes % 60).padStart(2, "0")}`;
  return `${Math.floor(hours / 24)}d${hours % 24}h`;
}
