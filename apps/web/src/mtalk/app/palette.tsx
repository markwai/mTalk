import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { isMtalkAppProject } from "@t3tools/client-runtime/mtalk/app";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { MessageSquareIcon } from "lucide-react";

import {
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
} from "../../components/CommandPalette.logic";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useProjects } from "../../state/entities";
import { useEnvironmentIdentities, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";

/** "Your mTalk App": a new Settings chat on each machine that has the reserved project. */
export function useMtalkAppPaletteGroups(query: string): readonly CommandPaletteGroup[] {
  const gt = useGT();
  const create = useNewThreadHandler();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const identities = useEnvironmentIdentities();
  const reserved = useProjects().filter(isMtalkAppProject);
  const permitted = useEnvironmentsWithScope(reserved, AuthOrchestrationOperateScope);
  const targets = reserved
    .filter((project) => permitted.has(project.environmentId))
    .toSorted(
      (a, b) =>
        Number(b.environmentId === primaryEnvironmentId) -
        Number(a.environmentId === primaryEnvironmentId),
    );
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const items: CommandPaletteActionItem[] = [];
  for (const project of targets) {
    const machine =
      identities.find((identity) => identity.environmentId === project.environmentId)?.label ??
      project.environmentId;
    const title =
      targets.length > 1 ? gt`Ask mTalk on ${{ machine }}` : gt`Ask mTalk: new Settings chat`;
    const searchTerms = ["Your mTalk App", "Ask mTalk", "Settings chat", machine];
    const haystack = [title, ...searchTerms].join(" ").toLowerCase();
    if (!tokens.every((token) => haystack.includes(token))) continue;
    items.push({
      kind: "action",
      value: `mtalk-app:${project.environmentId}`,
      title,
      searchTitle: title,
      searchTerms,
      icon: <MessageSquareIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await create(scopeProjectRef(project.environmentId, project.id));
      },
    });
  }
  return items.length > 0 ? [{ value: "mtalk-app", label: gt`Your mTalk App`, items }] : [];
}
