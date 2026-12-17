# Upstream sync worker

Do only the phase assigned by the parent. Read the project instructions and
`~/.agents/projects/mTalk.md` if present. Keep logs and the detailed plan in a private temporary
directory outside the checkout. Send the parent a short result and absolute paths. Return any
unresolved decision with its user impact, recommendation and alternative. Never ask Mark directly,
start another agent, push, publish, update an app or operate a live service. Never write to
`~/.t3`, kill processes by pattern or weaken a fork invariant.

## Status and duplicate detection

Check `git status --short --branch`, `git worktree list` and local `sync/upstream-*` branches.
Compare the fork on GitHub with upstream, even if local `main` is behind or has uncommitted edits.
Leave all unrelated edits and other checkouts alone.

```sh
git fetch origin main && git fetch upstream main &&
  fork=$(git rev-parse origin/main) &&
  upstream=$(git rev-parse upstream/main) &&
  git rev-list --left-right --count "$fork...$upstream"
```

Stop on a failed fetch. The right count is incoming. For a status request, return that count,
the compared revisions and any relevant pending sync. Do not create a branch or ask for approval.
For a sync, check for work already in flight before starting another. If nothing is incoming,
return that result. Distinguish "already prepared locally" from "already on origin/main".

## Plan only

Read `mtalk/FORK-CHANGELOG.md`, including "Last synced", `mtalk/HUMAN-DECISIONS.md` and
`mtalk/upstream-skips.txt` **at the fetched fork revision**. Check
`git log --grep='^chore(sync)' "$fork"`. A newer session or another Mac may already have resolved
the same questions.

Check recent agent history read-only, following the `query-fleet` skill's quota guidance. For
example, find the latest sessions, then inspect the decisions and final reports of the last two
or three relevant ones.

```sh
bun "$HOME/.agents/skills/query-fleet/query.ts" "
  select t.session_id, any_value(s.host) host, min(t.ts) first_ts, max(t.ts) last_ts
  from agent_history.search_turns(
    '\"sync-upstream.ts --dry-run\" or \"sync-upstream.ts --no-fetch\" or \"vp run sync:upstream\"',
    300, true) t
  join v_sessions s on s.id = t.session_id group by 1 order by first_ts desc limit 5"
```

Exclude the current run. If a matching sync is active elsewhere, report its state and stop.
If history is unavailable, note the gap in the plan and use the repository record. Label any
decision inferred from a later action. An inferred answer never authorizes a merge or release.

The runner compares **HEAD** with **upstream/main**. Use the clean isolated checkout provided for
this sync. If a **new, disposable** worktree starts at a stale parent commit and has no edits,
use `git switch --detach "$fork"` only there. Never switch the user's checkout or an existing
sync in progress. Use the Node version in that revision's `package.json` for each command.

```sh
test "$(git rev-parse HEAD)" = "$fork" && test "$(git rev-parse upstream/main)" = "$upstream" &&
  fnm exec --using="$(node -p 'require("./package.json").engines.node')" \
    node scripts/mtalk/sync-upstream.ts --dry-run --no-fetch --upstream-sha="$upstream"
git -c merge.renameLimit=200000 merge-tree --write-tree --name-only "$fork" "$upstream"
base=$(git merge-base "$fork" "$upstream")
git -c diff.renameLimit=200000 diff -M --name-status "$base" "$upstream"
git -c diff.renameLimit=200000 diff -M --name-status "$base" "$fork"
```

A merge-tree exit of 1 means conflicts. Count unique paths in the conflict section, excluding
the tree ID and diagnostic messages. The runner only prints a sample. Reconcile its incoming count
with Git and check the refs again before handing off.

Write the plan without editing tracked files. Include the full fork and upstream SHAs, checkout,
highlights, potential losses and open choices. Keep these details in the artifact for the next phase.

- Map each changelog entry to upstream changes and mark it untouched, auto-merging or conflicting.
  For every conflict record the path, owning feature, upstream change and intended resolution.
  Inspect fork edits missing from the changelog and flag entries to add during integration.
- Inspect incoming features for overlap or dependencies on stripped code. List excluded changes,
  skipped commits and anything superseded or dropped. Verify equivalent behavior before retiring
  a fork edit. Include the date and source for each relevant prior decision.
- Preserve mTalk identity, local state, updater, privacy and direct remote access. Exclude Clerk,
  Connect relay, telemetry, remote cache and stripped apps. Respect saved settings, Fleet's local
  switch and managed restrictions. Keep suggested replies and automatic Claude in Chrome access
  opt-in under the recorded decisions.

Return the checkout and plan paths, pinned revisions, counts, highlights, material risks and
new choices. Stop before merging, editing project files or running the test suite.

## Approved local integration

Read the saved plan and the parent's exact approval. Repeat the worktree, branch and recent
session checks immediately before integration. Stop for an active duplicate. Resume a prepared
branch from its verified state without repeating the merge. If given a new disposable checkout,
confirm its base as in planning.

Set `fork` and `upstream` from the approved plan. Refresh both refs without overwriting these
variables. If the fork changed, report the delta to the parent before proceeding. Keep the
approved upstream SHA even if newer commits have arrived. The runner checks that this SHA is
still in upstream's history. Stop if that check fails.

For a new merge, use only a clean isolated checkout assigned to this run. Wait for setup to finish.
Use the runner that supports `--upstream-sha`. Older versions silently ignore that flag and can
reset an existing branch. Never use `--in-place`.

```sh
test -z "$(git status --porcelain)" &&
  test "$(git rev-parse HEAD)" = "$fork" &&
  test "$(git rev-parse origin/main)" = "$fork" &&
  git grep -q '"upstream-sha"' HEAD -- scripts/mtalk/sync-upstream.ts &&
  fnm exec --using="$(node -p 'require("./package.json").engines.node')" \
    node scripts/mtalk/sync-upstream.ts --no-fetch --upstream-sha="$upstream"
```

The runner creates `sync/upstream-<UTC date>-<short SHA>`. If it exists, inspect the existing
work and report it to the parent. Never reset it. The runner strips excluded paths and writes
ignored `mtalk/SYNC-REPORT.md`.
Exit 2 means content conflicts remain, 3 means invariant failures. Diagnose any other failure.
Check `HEAD` and `MERGE_HEAD` against the approved pair before resolving or committing.

1. Follow each feature's "On conflict" rule. Start from upstream's current implementation and
   restore the fork's intent, following moved code to its new owner. Check the complete path even
   when Git merged it cleanly. Return unresolved changes in behavior to the parent.
2. Keep upstream logic and dependencies with the fork's bundle ID, scheme, CLI, state paths, port
   and exclusions. Start with upstream's lockfile, then run `vp i`. The runner applies
   `scripts/mtalk/brand.ts` to product source, catalogs, and user docs. Use
   `vp run brand:apply -- <paths>` for remaining brand copy, while preserving protected wire IDs,
   `~/.t3`, `migrate:t3`, and references to a separate T3 Code install. Keep real translations over
   English placeholders.
3. Check each entry in `mtalk/upstream-skips.txt` and undo any newly introduced skipped changes.
   The runner only reminds you. Set `apps/server/src/mtalk/upstreamVersion.ts` to the version from
   `git show "$upstream":apps/server/package.json`.
4. Update "Last synced", moved hooks, missing features and obsolete entries in the changelog.
   Reconcile the runner's generated conflict rows in `mtalk/HUMAN-DECISIONS.md`, retaining prior
   decisions, recording actual choices and keeping genuinely unresolved items open. Keep the
   per-path record in the report.
5. The stripper edits files on disk. Review and stage its changes, including deletions, along
   with the resolutions and fork records. Inspect `git diff --cached`, require no unmerged paths
   (`git ls-files -u`), no unstaged changes (`git diff --exit-code`) and no untracked source
   files. Keep the report and logs out of Git.
6. Commit locally as `chore(sync): merge upstream/main (<short sha>)`. Verify both parents
   and an empty `git status --porcelain` before testing. Recheck cleanliness at handoff.

## Verification and review fixes

Use the merged tree's pinned Node in every shell, for example
`fnm exec --using="$(node -p 'require("./package.json").engines.node')" vp run check:mtalk`.
Keep the tested revision stable during each run and record the SHA, command, exit status and log.
If code changes mid-run, repeat affected checks on the final revision.

- A green typecheck does not prove nothing was lost. Resolutions that take one side whole, and
  git's own auto-merge, can drop the other side's code while every file still compiles. For each
  file both sides changed (pair renamed paths from the `-M --name-status` lists, so a fork-edited
  file upstream renamed is included), compare each side's added lines against the merged file,
  restore real losses on upstream's code, and confirm fork-added tests still exist (port them if
  upstream rewrote the test file). Keep mTalk's `0.0.1` package versions; don't adopt upstream's
  release version bumps.
- Require `vp run check:mtalk`. Run `vp run check:changed` plus project checks for touched packages,
  translations and affected builds. The changed-file selector can compare against upstream and
  miss relevant tests.
- For a full sync, run `vp run test` across the workspace. mTalk has no CI covering this merge.
  Run every test beside a conflict and the command-line "Still works when" checks. Reconcile
  coverage explicitly if a run stopped early. Retry failing browser files in isolation.
- Compare failures against the **pre-sync fork SHA** in a separate clean baseline checkout, using
  its own pinned dependencies. Rerun just the failures there. Fix regressions and incorrect fork
  behavior. Flag concurrent work for its owner. Separate verified baseline failures, new failures,
  flaky reruns and untested cases. A passing subset does not make a failed suite green.
- Record per-feature evidence, per-path resolutions, commands, remaining gaps and review fixes in
  `mtalk/SYNC-REPORT.md`. Include the fork-edited and conflicted path lists for the parent to
  give an independent reviewer. Reserve real-client checks for the parent.

Return the checkout, branch, final SHA, report path, check results and any decisions or blockers.
For a review-fix assignment, work from the identified revision, address verified findings only,
rerun affected checks, and update that same report. Leave the prepared branch intact.
