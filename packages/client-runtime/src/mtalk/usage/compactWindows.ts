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

/**
 * A limit on one model only, such as Claude's weekly Fable allowance (`seven_day_fable`). Its label
 * is the model name ("Fable"); servers before that change sent "Weekly · Fable".
 */
export function isModelWindow(window: ServerProviderUsageWindow) {
  return window.modelIds !== undefined || /^(seven_day_|model:)/.test(window.id);
}

/** Antigravity meters model pools apart; its bucket ids name the pool (`gemini-5h`, `3p-weekly`). */
function poolHeading(window: ServerProviderUsageWindow) {
  const pool = /^(.+)-(5h|weekly)$/.exec(window.id)?.[1];
  if (!pool) return null;
  const family = window.label.replace(/(\s*·\s*|\s+)?\b(session|weekly|5-hour)$/i, "").trim();
  if (family && family !== "Antigravity") return family;
  return pool.charAt(0).toUpperCase() + pool.slice(1);
}

/** Model columns keep the same name even on accounts missing the general weekly limit. */
export function labelWindows(windows: readonly ServerProviderUsageWindow[]): WindowGroup[] {
  const groups = new Map<string | null, LabelledWindow[]>();
  for (const window of windows) {
    const model = isModelWindow(window);
    const heading = model ? null : poolHeading(window);
    const label = model ? window.label.replace(/^.* · /, "") : baseLabel(window);
    const line = groups.get(heading) ?? [];
    if (line.some((item) => item.label === label)) {
      // A second quota with the same description still needs its own visible cell.
      groups.set(window.id, [{ window, label }]);
    } else {
      line.push({ window, label });
      groups.set(heading, line);
    }
  }
  return [...groups].map(([heading, grouped]) => ({ heading, windows: grouped }));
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
  return [...minutes]
    .sort(
      ([a, durationA], [b, durationB]) =>
        durationA - durationB || Number(b === "wk") - Number(a === "wk"),
    )
    .map(([label]) => label);
}

/**
 * The window that decides when a line can serve: while a limit that blocks the whole account is
 * used up, the one that frees last; otherwise the most used one. A model's own limit (Fable's
 * weekly) blocks only that model, so it counts as blocking only on a line of model limits alone.
 */
export function decidingWindow(windows: readonly ServerProviderUsageWindow[]) {
  const general = windows.filter((window) => !isModelWindow(window));
  const blocking = general.length > 0 ? general : windows;
  const spent = blocking.filter((window) => window.usedPercent >= 100);
  if (spent.length > 0) {
    const resetAt = (window: ServerProviderUsageWindow) =>
      window.resetsAt ? Date.parse(window.resetsAt) : Number.POSITIVE_INFINITY;
    return { window: spent.sort((a, b) => resetAt(b) - resetAt(a))[0]!, blocked: true };
  }
  const window = [...windows].sort((a, b) => b.usedPercent - a.usedPercent)[0];
  return window ? { window, blocked: false } : null;
}

export function usageTone(usedPercent: number) {
  return usedPercent < 60 ? "ok" : usedPercent < 85 ? "warn" : "out";
}
