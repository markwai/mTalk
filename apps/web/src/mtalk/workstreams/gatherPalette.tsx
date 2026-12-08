import { gatherThreadHits } from "./gather";
import { threadKey } from "@t3tools/client-runtime/mtalk/workstreams";
import { useWorkstreamState } from "./state";
import { useGT } from "gt-react";
import { LayersIcon } from "lucide-react";
import type {
  CommandPaletteGroup,
  CommandPaletteActionItem,
} from "../../components/CommandPalette.logic";
import { useWorkstreams } from "./hooks";

export function useGatherPaletteGroups(
  groups: readonly CommandPaletteGroup[],
  enabled: boolean,
  query: string,
): readonly CommandPaletteGroup[] {
  const data = useWorkstreams();
  const gt = useGT();
  if (!data.enabled || !groups.some((group) => group.items.some((item) => item.threadRef)))
    return groups;
  const leads = new Set(
    data.threads.filter((t) => t.tags.some((tag) => tag.startsWith("ws-lead:"))).map(threadKey),
  );
  const visible = groups
    .map((g) => ({
      ...g,
      items: g.items.filter((i) => !i.threadRef || !leads.has(threadKey(i.threadRef))),
    }))
    .filter((g) => g.items.length > 0);
  if (!enabled || !query.trim()) return visible;
  const refs = visible.flatMap((g) =>
    g.items.flatMap((i) =>
      i.threadRef &&
      !i.threadContentMatch &&
      (i.value.startsWith("thread:") || i.value.startsWith("mtalk-fleet:"))
        ? [i.threadRef]
        : [],
    ),
  );
  const movable = gatherThreadHits(refs, data.threads, data.shells);
  if (!movable.length) return visible;
  const row: CommandPaletteActionItem = {
    kind: "action",
    value: "mtalk-gather",
    title:
      movable.length === 1
        ? gt`Gather 1 thread…`
        : gt`Gather ${{ count: movable.length }} threads…`,
    searchTerms: [],
    icon: <LayersIcon />,
    run: async () => {
      useWorkstreamState.setState({
        gather: movable.map((t) => ({ environmentId: t.environmentId, threadId: t.threadId })),
      });
    },
  };
  const first = visible.findIndex((g) => g.items.length > 0);
  return visible.map((g, i) =>
    i === first ? { ...g, items: [g.items[0]!, row, ...g.items.slice(1)] } : g,
  );
}
