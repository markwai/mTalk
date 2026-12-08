import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import { readWorkstreamTag } from "@t3tools/shared/mtalk/workstreamPlacement";

export function workstreamTargetRefusal(
  target: OrchestrationV2ThreadShell | null,
  name: string,
  launchedByLead: boolean,
) {
  if (!target || target.deletedAt) return "That thread no longer exists.";
  if (target.archivedAt) return "That thread is archived.";
  if (target.settledAt) return "That thread is settled.";
  if (target.pendingRuntimeRequest) return "That thread is awaiting an approval or question.";
  const tags = target.tags ?? [];
  const inherited =
    launchedByLead && !tags.some((tag) => tag.startsWith("ws:") || tag.startsWith("ws~:"));
  if (readWorkstreamTag(tags) !== name && !inherited)
    return "That thread is no longer a member of this workstream.";
  return undefined;
}
