import {
  buildPodDigestFetchSignature,
  groupPodDigestTargetsFromSignature,
  mergePodDigestCache,
  podMemberKey,
} from "@t3tools/client-runtime/mtalk/podGravity";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { PodThreadDigest } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { useConnectedEnvironmentIds } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { podCommands } from "./state";

const EMPTY_DIGESTS: ReadonlyMap<string, PodThreadDigest> = new Map();

/**
 * Fetches `mtalk.pods.digest` (including `lastAssistant`) for visible Pod member threads,
 * re-fetching only when a member's latest run changes and preserving healthy hosts on partial failure.
 */
export function usePodMemberDigests(
  members: readonly EnvironmentThreadShell[],
): ReadonlyMap<string, PodThreadDigest> {
  const connectedIds = useConnectedEnvironmentIds();
  const readDigest = useAtomCommand(podCommands.digest, { reportFailure: false });
  const [digestsByKey, setDigestsByKey] =
    useState<ReadonlyMap<string, PodThreadDigest>>(EMPTY_DIGESTS);

  const fetchSignature = buildPodDigestFetchSignature(members, connectedIds);
  const activeMemberKeyList = members.map(podMemberKey).toSorted().join("\n");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches Pod member digests from each connected host when member runs change
  useEffect(() => {
    if (!fetchSignature) return;
    let cancelled = false;
    const byEnv = groupPodDigestTargetsFromSignature(fetchSignature);
    const activeKeys = new Set(activeMemberKeyList ? activeMemberKeyList.split("\n") : []);

    void Promise.all(
      [...byEnv].map(async ([environmentId, threadIds]) => {
        const result = await readDigest({ environmentId, input: { threadIds } });
        return {
          environmentId,
          ok: result._tag === "Success",
          digests: result._tag === "Success" ? result.value : [],
        };
      }),
    ).then((batches) => {
      if (cancelled) return;
      setDigestsByKey((prev) => mergePodDigestCache(prev, batches, activeKeys));
    });

    return () => {
      cancelled = true;
    };
  }, [fetchSignature, activeMemberKeyList, readDigest]);

  return fetchSignature ? digestsByKey : EMPTY_DIGESTS;
}
