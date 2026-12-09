import * as DateTime from "effect/DateTime";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import { readWorkstreamTag } from "@t3tools/shared/mtalk/workstreamPlacement";

export function workstreamTargetRefusal(
  target: OrchestrationV2ThreadShell | null,
  name: string,
  now: number,
) {
  if (!target || target.deletedAt) return "That thread no longer exists.";
  if (target.archivedAt) return "That thread is archived.";
  if (target.snoozedUntil && DateTime.toEpochMillis(target.snoozedUntil) > now)
    return "That thread is snoozed.";
  if (target.settledAt) return "That thread is settled.";
  if (target.pendingRuntimeRequest) return "That thread is awaiting an approval or question.";
  if (target.hasActionableProposedPlan) return "That thread is awaiting your answer to its plan.";
  if (readWorkstreamTag(target.tags ?? []) !== name)
    return "That thread is no longer a member of this workstream.";
  return undefined;
}
