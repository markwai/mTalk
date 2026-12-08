import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { compactCountdown, labelWindows } from "./threadDetailsAccountUsage.logic";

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
  it("names a model window only where two would share a label", () => {
    expect(
      labels([
        window("Session", "session"),
        window("Weekly", "weekly"),
        window("Weekly · Fable", "weekly"),
      ]),
    ).toEqual([[null, ["5h", "wk", "Fable"]]]);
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
  });
});

it("counts down like the sidebar", () => {
  const now = Date.parse("2026-12-08T12:00:00Z");
  const at = (minutes: number) => ({
    ...window("Session", "session"),
    resetsAt: new Date(now + minutes * 60_000).toISOString(),
  });
  expect(compactCountdown(at(36), now)).toBe("36m");
  expect(compactCountdown(at(125), now)).toBe("2h05");
  expect(compactCountdown(at(76 * 60), now)).toBe("3d4h");
  expect(compactCountdown(at(-5), now)).toBe("0m");
});
