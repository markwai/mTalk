// oxlint-disable t3code/no-untranslated-copy -- These labels are internal reason keys translated at the UI boundary.
import type { WorkstreamThread } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadKey } from "@t3tools/client-runtime/mtalk/workstreams";
export function gatherIneligibleReason(t: WorkstreamThread, shell?: EnvironmentThreadShell) {
  if (t.tags.some((tag) => tag.startsWith("ws-lead:"))) return "Workstream chat";
  if (shell?.archivedAt || shell?.deletedAt) return "Archived";
  if (t.scheduled) return "Scheduled";
  if (shell?.workflowRun) return "Workflow run";
  if (shell?.delegatedFrom) return "Delegated";
  if (shell?.lineage.sideChat) return "Side chat";
  if (shell?.lineage.parentThreadId && shell.lineage.relationshipToParent !== "fork")
    return "Subagent";
  if (t.excluded) return "Unavailable thread";
  if (t.automaticEligible === false) return "Offline or read only";
  return null;
}
export function gatherThreadHits(
  refs: readonly { environmentId: string; threadId: string }[],
  threads: readonly WorkstreamThread[],
  shells: readonly EnvironmentThreadShell[],
) {
  const keys = new Set(refs.map(threadKey));
  return threads.filter(
    (t) =>
      keys.has(threadKey(t)) &&
      !gatherIneligibleReason(
        t,
        shells.find((s) => s.environmentId === t.environmentId && s.id === t.threadId),
      ),
  );
}
