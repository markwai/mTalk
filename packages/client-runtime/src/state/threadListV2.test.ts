import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { previewThreads } from "../threadRowPreviewThreads.ts";
// Through the entry apps import, which evaluates threadListV2.ts before threadList.ts.
import { buildThreadListV2Items, buildThreadListV2ListItems } from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

describe("buildThreadListV2Items", () => {
  it.each([
    { expanded: true, selected: false, visible: true },
    { expanded: false, selected: false, visible: false },
    { expanded: false, selected: true, visible: true },
  ])(
    "keeps Working first with expanded=$expanded and selected=$selected",
    ({ expanded, selected, visible }) => {
      const threads = [
        { ...settledOther!, settledOverride: "settled" as const },
        working!,
        active!,
        { ...settledOpen!, settledOverride: "settled" as const },
        { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" },
      ];
      const layout = buildThreadListV2Items({
        threads,
        environmentId: null,
        searchQuery: "",
        now: NOW,
        workingShelfEnabled: true,
        isWorking: (thread) => thread.id === working!.id,
        workingShelfExpanded: expanded,
        settledShelfExpanded: false,
        selectedThreadKey: selected
          ? `${working!.environmentId}:${working!.id}`
          : `${settledOpen!.environmentId}:${settledOpen!.id}`,
      });

      expect(layout.items.map((item) => [item.thread.id, item.variant, item.pinned])).toEqual([
        ...(visible ? [[working!.id, "card", false]] : []),
        [pinned!.id, "card", true],
        [active!.id, "card", false],
        ...(!selected ? [[settledOpen!.id, "slim", false]] : []),
      ]);
      expect(layout).toMatchObject({
        workingCount: 1,
        workingShelfHeaderIndex: 0,
        workingVisibleCount: visible ? 1 : 0,
        snoozedShelfHeaderIndex: null,
        settledCount: 2,
        settledShelfHeaderIndex: visible ? 3 : 2,
      });

      const rows = buildThreadListV2ListItems({
        ...layout,
        pendingTasks: [],
        workingShelfExpanded: expanded,
        settledShelfExpanded: false,
      });
      expect(rows.map((row) => (row.type === "v2-thread" ? row.item.thread.id : row.type))).toEqual(
        [
          "v2-working-shelf",
          ...(visible ? [working!.id] : []),
          pinned!.id,
          active!.id,
          "v2-settled-shelf",
          ...(!selected ? [settledOpen!.id] : []),
        ],
      );
    },
  );
});
