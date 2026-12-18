import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, PodThreadDigest, ThreadId } from "@t3tools/contracts";
import { podThreadKey } from "@t3tools/shared/mtalk/pods";
import { useEffect, useState } from "react";

import { useConnectedEnvironmentIds } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { podCommands } from "./state";

const EMPTY_DIGESTS: ReadonlyMap<string, PodThreadDigest> = new Map();

/**
 * Fetches `mtalk.pods.digest` (including `lastAssistant`) for visible Pod member threads,
 * re-fetching only when a member finishes a turn or its latest run changes.
 */
export function usePodMemberDigests(
  members: readonly EnvironmentThreadShell[],
): ReadonlyMap<string, PodThreadDigest> {
  const connectedIds = useConnectedEnvironmentIds();
  const readDigest = useAtomCommand(podCommands.digest, { reportFailure: false });
  const [digestsByKey, setDigestsByKey] =
    useState<ReadonlyMap<string, PodThreadDigest>>(EMPTY_DIGESTS);

  const connectedSet = new Set(connectedIds);
  const fetchSignature = members
    .filter((member) => connectedSet.has(member.environmentId))
    .map((member) =>
      JSON.stringify([
        member.environmentId,
        member.id,
        member.latestRun?.runId ?? "",
        member.latestRun?.status ?? "",
        member.latestRun?.completedAt ?? "",
        member.updatedAt,
      ]),
    )
    .toSorted()
    .join("\n");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches Pod member digests from each connected host when member runs change
  useEffect(() => {
    if (!fetchSignature) return;
    let cancelled = false;
    const byEnv = new Map<EnvironmentId, ThreadId[]>();
    for (const line of fetchSignature.split("\n")) {
      const [environmentId, threadId] = JSON.parse(line) as [EnvironmentId, ThreadId];
      const list = byEnv.get(environmentId) ?? [];
      list.push(threadId);
      byEnv.set(environmentId, list);
    }

    void Promise.all(
      [...byEnv].map(async ([environmentId, threadIds]) => {
        const result = await readDigest({ environmentId, input: { threadIds } });
        return result._tag === "Success" ? result.value : [];
      }),
    ).then((batches) => {
      if (cancelled) return;
      const next = new Map<string, PodThreadDigest>();
      for (const batch of batches) {
        for (const digest of batch) {
          next.set(podThreadKey(digest), digest);
        }
      }
      setDigestsByKey(next);
    });

    return () => {
      cancelled = true;
    };
  }, [fetchSignature, readDigest]);

  return fetchSignature ? digestsByKey : EMPTY_DIGESTS;
}
