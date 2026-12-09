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
  // A reset that already passed has no countdown; the row says it was not read since.
  if (countdown.kind === "now") return null;
  if (countdown.kind === "momentarily") return "0m";
  const minutes = Math.floor(countdown.ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h${String(minutes % 60).padStart(2, "0")}`;
  return `${Math.floor(hours / 24)}d${hours % 24}h`;
}

const KIND_MINUTES = {
  session: 300,
  weekly: 10_080,
  monthly: 43_200,
  other: Number.POSITIVE_INFINITY,
};

/** A section's columns: every short label its accounts use, shortest window first (5h, wk, Fable). */
export function sectionColumns(lines: readonly (readonly LabelledWindow[])[]) {
  const minutes = new Map<string, number>();
  for (const { window, label } of lines.flat()) {
    if (!minutes.has(label)) {
      minutes.set(label, window.windowDurationMins ?? KIND_MINUTES[window.kind]);
    }
  }
  return [...minutes].toSorted((a, b) => a[1] - b[1]).map(([label]) => label);
}

/**
 * The window that decides when a line can serve: while a limit that blocks the whole account is
 * used up, the one that frees last; otherwise the most used one. A model's own limit ("Weekly ·
 * Fable") blocks only that model, so it counts as blocking only on a line of model limits alone.
 */
export function decidingWindow(windows: readonly ServerProviderUsageWindow[]) {
  const general = windows.filter((window) => qualifierOf(window) === null);
  const blocking = general.length > 0 ? general : windows;
  const spent = blocking.filter((window) => window.usedPercent >= 100);
  if (spent.length > 0) {
    const resetAt = (window: ServerProviderUsageWindow) =>
      window.resetsAt ? Date.parse(window.resetsAt) : Number.POSITIVE_INFINITY;
    return { window: spent.toSorted((a, b) => resetAt(b) - resetAt(a))[0]!, blocked: true };
  }
  const window = windows.toSorted((a, b) => b.usedPercent - a.usedPercent)[0];
  return window ? { window, blocked: false } : null;
}

export function usageTone(usedPercent: number) {
  return usedPercent < 60 ? "ok" : usedPercent < 85 ? "warn" : "out";
}
