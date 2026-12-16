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
const fable = (label: string) => ({
  ...window(label, "weekly", 10080),
  id: "seven_day_fable",
});
const labels = (windows: ServerProviderUsageWindow[]) =>
  labelWindows(windows).map((group) => [group.heading, group.windows.map((w) => w.label)]);

describe("labelWindows", () => {
  it("keeps a model window in the same column without a general weekly reading", () => {
    for (const label of ["Fable", "Weekly · Fable"]) {
      expect(
        labels([window("Session", "session"), window("Weekly", "weekly"), fable(label)]),
      ).toEqual([[null, ["5h", "wk", "Fable"]]]);
      expect(labels([fable(label)])).toEqual([[null, ["Fable"]]]);
    }
  });

  it("groups Antigravity's model pools so 5h and weekly stay apart", () => {
    const pool = (id: string, label: string, kind: "session" | "weekly") => ({
      ...window(label, kind, kind === "session" ? 300 : 10080),
      id,
    });
    expect(
      labels([
        pool("gemini-5h", "Session", "session"),
        pool("gemini-weekly", "Weekly", "weekly"),
        pool("3p-5h", "Claude and GPT session", "session"),
        pool("3p-weekly", "Claude and GPT weekly", "weekly"),
      ]),
    ).toEqual([
      ["Gemini", ["5h", "wk"]],
      ["Claude and GPT", ["5h", "wk"]],
    ]);
    expect(
      labels([
        pool("gemini-weekly", "Gemini Models · Weekly", "weekly"),
        pool("gemini-5h", "Gemini Models · 5-hour", "session"),
        pool("3p-weekly", "Claude and GPT models · Weekly", "weekly"),
        pool("3p-5h", "Claude and GPT models · 5-hour", "session"),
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
      ["Gemini", ["5h", "wk"]],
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
    labelWindows([fable("Fable")]),
    labelWindows([window("Weekly", "weekly", 10080), fable("Weekly · Fable")]),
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
    decidingWindow([
      at("Session", 10, 1),
      at("Weekly", 30, 9),
      { ...at("Fable", 100, 9), id: "seven_day_fable" },
    ]),
  ).toMatchObject({ window: { label: "Fable" }, blocked: false });
});
