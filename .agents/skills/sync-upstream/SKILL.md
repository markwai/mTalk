---
name: sync-upstream
description: Use for “sync upstream”, catching mTalk up to T3 Code (pingdotgg/t3code), planning or resuming a sync, or checking how far behind the fork is. Delegate the detailed work and get approval before merging locally.
---

# Sync the fork with upstream

You are the parent. Read `AGENTS.md` and `~/.agents/projects/mTalk.md`. Own the conversation,
decisions, independent review and final report. If assigned a worker phase, follow only the
[worker instructions](references/worker.md) for that phase. Never delegate recursively.

Keep the conversation focused on what changes for Mark. Share the plan, material milestones,
decisions and a single verified outcome. Keep file lists, commands, retries and intermediate
test counts in the linked report. Never forward raw worker output as the answer.

## Pick up where Mark left off

- **Status only** (“how far behind?”) — delegate just the status check in the shared checkout.
  Report the incoming count, revisions and any pending sync. Stop without asking for approval.
- **Duplicate** — report the active sync or reuse its result. If Mark asks what the plan was,
  show it again. Neither a repeat nor a clarification grants new permission.
- **Already approved** — resume from the saved plan and Mark's explicit approval. Prior
  decisions guide policy. They never authorize a new range.
- **Rerun** — retry just the requested step on the same approved work without asking again.
- **Changed scope** — leave newer upstream commits for the next sync. Reconcile a moving fork
  base. If expanding the range or changing behavior, access, cost or risk, explain and ask
  only about that change.

## Delegate one phase at a time

Branding is deterministic. `scripts/mtalk/brand.ts` is the fork's name map and
`vp run brand:apply -- <paths>` reapplies it to product source, catalogs, and user docs. The sync
runner resolves a conflict automatically when the fork side equals the map-applied merge base,
then reapplies the map to cleanly merged upstream files. Preserve protected wire IDs and explicit
references to a separate T3 Code install.

In mTalk, call `orchestrator_capabilities` before the first `delegate_task`. For each task use
a fresh `clientRequestId`, the project model in `target` and effort in `target.options`.
Follow `next` without polling. Outside mTalk, use the available sub-agent mechanism under
project rules. If delegation is unavailable, disclose the limitation and follow the runtime's
fallback rules. Never present a self-review as independent.

For a sync, use `isolation: "shared"` only in a clean checkout dedicated to this sync.
Otherwise use `isolation: "worktree"` for planning. Pass the resulting absolute path to
later shared tasks as their only working directory (`shared` starts in the parent).
Never set up a child's checkout in the shell or ask a child to do so.

Give each worker the absolute path to [worker instructions](references/worker.md), the
phase, starting context, allowed checkout and stopping point. Workers return a short result,
evidence paths and blockers to you. They never ask Mark, spawn agents, land, push, publish or install apps.
Leave unrelated edits, including generated files, untouched and out of the sync. Use
isolation instead of asking Mark to commit, stash or discard them.

### 1. Plan

Delegate one dry run with duplicate detection. Stop if another sync is active or the range
is empty. Otherwise read the saved plan and retain its path and full `origin/main` and
`upstream/main` SHAs. **Show the plan before asking.** Summarize the incoming count, a few
highlights, any risks or losses, what stays the same and what you'll verify. Group conflicts
by their effect on users. Link the details. Stop here for a plan-only request.

### 2. Get a decision

Unless Mark already approved this plan, ask once with the question tool and wait for a yes.
The question must stand alone even if Mark never saw the plan. State the scope, user impact,
recommendation, any new choices and limits. Name both options and their effects for a real
tradeoff. Explain unfamiliar features by what Mark would see, what runs automatically and
any cost or access change. Apply settled decisions without asking again. Adapt this example
to the actual changes.

> Should I prepare and verify these 12 upstream changes on a separate branch?
>
> 1. Bring in the reconnect fixes and keep mTalk’s updater and privacy protections.
> 2. Keep suggested replies off unless you enabled them. They use an extra model request
>    to draft a follow-up you can edit. Nothing is sent automatically.
> 3. Resolve conflicts, run tests and get an independent review. I'll report back before
>    changing main, pushing or updating any app.
>
> **Prepare and verify locally** · **Revise the plan** · **Stop here**

### 3. Integrate and verify locally

Give a new worker the plan path, both full SHAs and Mark's exact approval and decisions.
Have it verify the inputs before writing, integrate only the approved range and return the
local branch, commit, resolutions, checks and gaps. Handle routine issues without asking.
If the scope changes, pause only the affected work and bring the decision back to Mark.

## Review and hand back

Give a fresh read-only reviewer the conflicted and fork-edited diffs, both path lists and
`mtalk/FORK-CHANGELOG.md`. Ask which features or invariants regressed. Verify findings,
fix real issues and rerun affected checks. Check the final revision and results yourself.
Lead with what is ready locally, what remains unverified and what has actually shipped.
Give the branch and SHA, highlights, **Calls I made**, review outcome and any failed or
skipped checks with reasons. Link the full report.

Leave the work on the sync branch. Require explicit permission separately for landing on
`main`, pushing, and each release or install. Honor any already granted. Follow project
landing rules. Merge any new `origin/main` work into the branch, preserve the intent of both
sides and reverify changes before landing. Save the report before cleanup. After the push,
run [the real-client checks](references/after-landing.md) yourself and report their limits.
