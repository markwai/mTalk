# Review gate queue

## Problem and goal

Authored SignalSpace PRs can wait for a review-gate request even when Fleet already knows which
head is eligible. The mobile PR list should make that next action visible and prepare a Slack
message without sending anything or changing GitHub state. Existing PR browsing and saved filters
must keep their current behavior.

## Upstream prior art

The upstream search on December 12, 2026 found no review-gate queue implementation in
`pingdotgg/t3code`. The closest results were general pull-request and queued-message work, including
[PR #50800](https://github.com/pingdotgg/t3code/pull/50800), which is unrelated to review-gate
eligibility. This is a fork-only addition backed by mTalk's local Fleet digest.

## Options considered

- A recurring Slack DM would remind Mark, but it would not provide a durable queue or prove that a
  copied link was requested.
- A client-side GitHub classifier can show merge and check blockers, but it cannot identify Fleet's
  gate decision and can offer a false-positive link when review threads are still open.
- A server-side read of Fleet's local digest can reuse the existing gate decision. It is local-only,
  read-only, and can require the digest head to match the GitHub listing head.

## Decision

Open **PRs → Needs action** to find ready links first and see what blocks the rest.
**Authored** also shows waiting and approved rows. Both views list your open SignalSpace PRs
across connected environments. Counts and Copy cover loaded PRs. Use **Load more** for later
pages. **Browse** retains its saved filters and handles searches.

A PR can be copied only if Fleet reports `review` with the exact `needs a gate run` note for
the current commit. The PR must be open, out of draft, mergeable, and passing all reported
checks, including optional ones. A reported rebase requirement blocks Copy. GitHub listings
report mergeability but omit branch update requirements. A mergeable PR behind its base
branch can still need a gate, just as it can in Fleet.

A human approval or request for changes rules out Copy. A GitHub approval counts as bot-only
when every current opinion is a bot approval and the complete set is available. **Gate approved**
can mean one human has approved while GitHub still requires additional reviewers. Browse keeps
the original GitHub verdict. An offline or unverified decision cannot enable Copy.

## Implementation

- `apps/server/src/mtalk/fleet/ReviewGateSnapshot.ts` reads `~/.local/state/fleet/fleet.db` with
  SQLite read-only access and expires snapshots after 70 minutes, matching Fleet's full-snapshot
  cadence.
- `apps/server/src/pullRequest/PullRequestService.ts` attaches the optional gate status only to
  authored `github.com/HammingHQ/signalspace` rows and only when the Fleet head matches.
- `packages/contracts/src/pullRequest.ts` carries the optional head SHA and gate state.
- `apps/mobile/src/features/pull-requests/PullRequestsScreen.tsx` adds the queue tabs, status card,
  blocker labels, and safe batch clipboard copy.
- `apps/mobile/src/features/pull-requests/reviewGateQueue.ts` classifies rows and prepares escaped
  rich text. Each line starts with the linked PR number followed by its title. Plain-text paste
  destinations keep the number and title but may drop the hyperlink.

**Copy ready links** rechecks the displayed candidates on their owning environments. It starts
from a fresh list response, follows new cursors, and skips changed commits and failed reads.
A partial copy reports counts. If no links can be copied, a warning explains why.
Copying leaves the gate state unchanged. The user sends the request in Slack. Desktop keeps
its existing PR browser.

## Verification

On an iPad simulator, live authored PRs with unmet prerequisites left Copy disabled. After a
PR with only a bot approval became eligible in Fleet, the queue showed one ready and three
blocked. Copy rechecked the real PR, and the clipboard contained its number and title.

An isolated digest and synthetic rows exercised ready, waiting, approved, and partial-copy states with three
unreachable sibling environments. The iOS clipboard carried two GitHub links. After one row
became posted, the next copy kept just the other link. Local plain-text paste preserved Unicode
and punctuation. Slack rendering and physical-device installation were outside this test.
