import { useAtomValue } from "@effect/atom-react";
import { prKey, reviewStatus } from "@t3tools/client-runtime/mtalk/workstreams";
import type { ThreadPullRequestLink } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useNowMinute } from "../../hooks/useNowMinute";
import { environmentThreadShells } from "../../state/threads";
import { ReviewStatusLine } from "./ReviewStatus";

/** The newest reviewer read of each pull request a thread links, which listings do not carry. */
const reviewedLinksAtom = Atom.make((get) => {
  const byKey = new Map<string, ThreadPullRequestLink>();
  for (const thread of get(environmentThreadShells.quietThreadShellsAtom))
    for (const link of thread.pullRequests) {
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

/** A listed pull request's review line, when a thread links it and the listing still reads open. */
export function LinkedReviewStatus({
  pr,
}: {
  pr: Pick<ThreadPullRequestLink, "host" | "repository" | "number"> & {
    readonly state: string;
    readonly isDraft: boolean;
  };
}) {
  const status = useAtomValue(linkedReviewStatusAtom(prKey(pr)));
  const minute = useNowMinute();
  if (!status || pr.state !== "open" || pr.isDraft) return null;
  return (
    <ReviewStatusLine parts={status} now={Date.parse(`${minute}Z`)} className="min-w-0 truncate" />
  );
}
