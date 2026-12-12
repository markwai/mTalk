import * as DateTime from "effect/DateTime";
import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  compactCountdown,
  decidingWindow,
  labelWindows,
  sectionColumns,
} from "./compactWindows.ts";

const window = (
  label: string,
  kind: ServerProviderUsageWindow["kind"],
  windowDurationMins?: number,
): ServerProviderUsageWindow => ({
  id: label,
  label,
  kind,
  usedPercent: 10,
  ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
});
const labels = (windows: ServerProviderUsageWindow[]) =>
  labelWindows(windows).map((group) => [group.heading, group.windows.map((w) => w.label)]);

describe("labelWindows", () => {
  it("keeps a model window in the same column without a general weekly reading", () => {
    expect(
      labels([
        window("Session", "session"),
        window("Weekly", "weekly"),
        window("Weekly · Fable", "weekly"),
      ]),
    ).toEqual([[null, ["5h", "wk", "Fable"]]]);
    expect(labels([window("Weekly · Fable", "weekly")])).toEqual([[null, ["Fable"]]]);
  });

  it("groups Antigravity's model pools so 5h and weekly stay apart", () => {
    expect(
      labels([
        window("Gemini Models · Weekly", "weekly", 10080),
        window("Gemini Models · 5-hour", "session", 300),
        window("Claude and GPT models · Weekly", "weekly", 10080),
        window("Claude and GPT models · 5-hour", "session", 300),
      ]),
    ).toEqual([
      ["Gemini Models", ["wk", "5h"]],
      ["Claude and GPT models", ["wk", "5h"]],
    ]);
    expect(
      labels(
        ["gemini", "3p"].flatMap((pool) => [
          { ...window("Antigravity · 5-hour", "session", 300), id: pool + "-5h" },
          { ...window("Antigravity · Weekly", "weekly", 10080), id: pool + "-weekly" },
        ]),
      ),
    ).toEqual([
      ["gemini", ["5h", "wk"]],
      ["3p", ["5h", "wk"]],
    ]);
  });
});

it("counts down like the sidebar", () => {
  const now = Date.parse("2026-12-08T12:00:00Z");
  const at = (minutes: number) => ({
    ...window("Session", "session"),
    resetsAt: DateTime.formatIso(DateTime.makeUnsafe(now + minutes * 60_000)),
  });
  expect(compactCountdown(at(36), now)).toBe("36m");
  expect(compactCountdown(at(125), now)).toBe("2h05");
  expect(compactCountdown(at(76 * 60), now)).toBe("3d4h");
  expect(compactCountdown(at(-5), now)).toBeNull();
});

it("orders a section's columns shortest window first", () => {
  const lines = [
    labelWindows([window("Weekly · Fable", "weekly", 10080)]),
    labelWindows([window("Weekly", "weekly", 10080), window("Weekly · Fable", "weekly", 10080)]),
    labelWindows([window("Session", "session", 300), window("Weekly", "weekly", 10080)]),
  ].flatMap((groups) => groups.map((group) => group.windows));
  expect(sectionColumns(lines)).toEqual(["5h", "wk", "Fable"]);
});

it("shows when a used-up line serves again, else its busiest window", () => {
  const at = (label: string, usedPercent: number, hours: number) => ({
    ...window(label, "weekly"),
    usedPercent,
    resetsAt: DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2026, 11, 8, hours))),
  });
  expect(decidingWindow([at("a", 100, 1), at("b", 100, 9), at("c", 40, 2)])).toMatchObject({
    window: { label: "b" },
    blocked: true,
  });
  expect(decidingWindow([at("a", 30, 1), at("b", 70, 9)])).toMatchObject({
    window: { label: "b" },
    blocked: false,
  });
  expect(decidingWindow([])).toBeNull();
  // A spent model limit leaves the account serving other models.
  expect(
    decidingWindow([at("Session", 10, 1), at("Weekly", 30, 9), at("Weekly · Fable", 100, 9)]),
  ).toMatchObject({ window: { label: "Weekly · Fable" }, blocked: false });
});
