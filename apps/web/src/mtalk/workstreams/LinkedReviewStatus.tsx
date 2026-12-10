import { useAtomValue } from "@effect/atom-react";
import {
  prKey,
  reviewStatus,
  type ReviewStatusPart,
} from "@t3tools/client-runtime/mtalk/workstreams";
import { visibleThreadPullRequests } from "@t3tools/client-runtime/thread-pull-requests";
import type { PullRequestListEntry, ThreadPullRequestLink } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useNowMinute } from "../../hooks/useNowMinute";
import { environmentThreadShells } from "../../state/threads";
import { ReviewStatusLine } from "./ReviewStatus";

/** The newest reviewer read of each pull request a thread links, which listings do not carry. */
const reviewedLinksAtom = Atom.make((get) => {
  const byKey = new Map<string, ThreadPullRequestLink>();
  for (const thread of get(environmentThreadShells.quietThreadShellsAtom))
    for (const link of visibleThreadPullRequests(thread.pullRequests)) {
      if (!link.snapshot?.review) continue;
      const prior = byKey.get(prKey(link))?.snapshot;
      if (!prior || prior.syncedAt < link.snapshot.syncedAt) byKey.set(prKey(link), link);
    }
  return byKey;
});

const linkedReviewStatusAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const link = get(reviewedLinksAtom).get(key);
    return link ? reviewStatus(link) : null;
  }).pipe(Atom.withEquality((a, b) => JSON.stringify(a) === JSON.stringify(b))),
);

function TimedStatus({ parts }: { parts: readonly ReviewStatusPart[] }) {
  const minute = useNowMinute();
  return (
    <ReviewStatusLine parts={parts} now={Date.parse(`${minute}Z`)} className="min-w-0 truncate" />
  );
}

/**
 * A listed pull request's review line when a thread links it. The listing is the fresher read, so
 * its own closed, draft, failing or conflicting state keeps the row's earlier labels.
 */
export function LinkedReviewStatus({
  pr,
}: {
  pr: Pick<
    PullRequestListEntry,
    "host" | "repository" | "number" | "state" | "isDraft" | "checksState" | "mergeability"
  >;
}) {
  const status = useAtomValue(linkedReviewStatusAtom(prKey(pr)));
  if (
    !status ||
    pr.state !== "open" ||
    pr.isDraft ||
    pr.checksState === "failing" ||
    pr.mergeability === "conflicting"
  )
    return null;
  return (
    <TimedStatus
      parts={
        pr.checksState === "passing" ? status : status.filter((p) => p.kind !== "checks-passed")
      }
    />
  );
}
