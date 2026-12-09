---
name: sync-upstream
description: Catch mTalk up to upstream T3 Code (pingdotgg/t3code). Use when the user says "sync upstream", "catch up to upstream", "merge upstream", or asks how far behind upstream the fork is. Always starts with a dry run and a plan the user approves before anything is merged.
---

# Sync mTalk with upstream

mTalk is a fork. A sync has two halves, and the first never changes the repo:

1. **Plan** (always): dry run, then tell the user what will happen. Stop for a yes.
2. **Merge** (only after the yes): merge on a branch, resolve, verify, review, hand back.

Read `mtalk/FORK-CHANGELOG.md` first. It lists every fork feature, the upstream files it touches,
the rule to follow on conflict, and the check that proves it survived. It is the source for
everything the plan says about what is preserved.

## 1. Plan

### Start from current `main` and earlier decisions

Other Macs sync too. Before planning anything:

```sh
git fetch origin main && git fetch upstream main
git rev-list --left-right --count main...origin/main   # expect "0 0"
```

If local `main` is behind `origin/main`, fast-forward it (`git pull --ff-only`, clean tree only)
before planning. A plan built on a stale `main` is wrong from the first line. On 2026-12-08 one
was built 871 commits behind, after another Mac had already merged most of the same upstream
range.

Then recover what earlier syncs decided. The repo record comes first: `mtalk/HUMAN-DECISIONS.md`
(Resolved), the "Last synced" line, and `git log --grep '^chore(sync)' origin/main`. Decisions
made only in chat, and agent memory on other Macs, are not in the repo. Read them from agent
history (read-only; the `query-fleet` skill covers setup and quota):

```sh
Q="bun $HOME/.agents/skills/query-fleet/query.ts"
# Sessions that ran a sync, newest first
$Q "select t.session_id, any_value(s.host) host, min(t.ts) first_ts, max(t.ts) last_ts
    from agent_history.search_turns('\"sync-upstream.ts --dry-run\" or \"vp run sync:upstream\"', 300, true) t
    join v_sessions s on s.id = t.session_id group by 1 order by first_ts desc limit 5"
# For the last 2-3 sessions: the plan, the questions asked, and the reports
$Q "select ts, tool_name, substr(content, 1, 3000) c from v_turns where session_id = '<id>'
    and (tool_name in ('AskUserQuestion', 'mcp__t3-code__send_to_user')
      or (role = 'assistant' and kind = 'text' and length(content) > 600))
    order by ts"
```

- Answers to question-tool prompts are not stored. Infer each answer from what the session did
  next and from its final report, and say that you inferred it.
- If a sync session is still running (activity in the last few hours and its merge not yet on
  `origin/main`), stop and tell the user rather than start a second sync.
- If agent history is unavailable (no reader key, `quotaExceeded`), say so and plan from the repo
  record alone.

### Dry run

Run all of this without modifying the working tree.

```sh
git status --short                                    # note uncommitted work
git rev-list --left-right --count main...upstream/main
node scripts/mtalk/sync-upstream.ts --dry-run --no-fetch
git merge-tree --write-tree --name-only main upstream/main   # real conflicts, in memory
```

Then check the changelog against reality:

- For each entry, intersect its "Upstream files touched" with the files upstream changed
  (`git diff --name-only $(git merge-base main upstream/main) upstream/main`).
- Diff the fork against the merge base and look for edited upstream files that no entry covers.
  Those are undocumented fork changes: read them, and add an entry before merging (or tell the
  user the edit looks accidental).
- For upstream commits that add a feature (`feat` titles), check whether one overlaps a fork
  feature or depends on something the fork strips.

Report the plan to the user in this shape, in plain language, leading with the counts:

- **Incoming:** how many commits, and the handful of upstream features and fixes worth knowing
  about. Do not list all of them.
- **Preserved:** each fork feature from the changelog and its status: _untouched_ (upstream did not
  change its files), _auto-merges_ (same file, no conflict), or _conflicts_.
- **Conflicts:** each conflicting file, which fork feature it belongs to, what upstream changed
  there, and how you will resolve it under the changelog's rule.
- **Overwritten or dropped:** any fork behaviour that will not survive. When upstream now covers a
  fork feature, say so and plan to build on upstream's version, then verify the fork's intent and
  patch gaps; don't propose a bare take. Say "none" when there is none.
- **Not adopted:** upstream changes the fork will reject (relay, Clerk, telemetry, updater), and
  anything in `mtalk/upstream-skips.txt`.
- **Previously decided:** each earlier decision that applies to this range again (for example,
  strip `apps/mobile-nitro`, or keep the PATH `agy` rules). Restate the decision, then give its
  date and source (a `HUMAN-DECISIONS.md` entry, a commit, or the session ID and host). The user
  confirms these in the approval question as a group instead of deciding each one again.
- **Needs your call:** only new product choices, each with a recommendation.

Ask for approval with the question tool and stop. Do not merge on an earlier or general go-ahead.

## 2. Merge

Requires a clean tree on `main`. If the user has uncommitted work, ask whether to commit or stash
it; never discard it.

1. `vp run sync:upstream` (creates `sync/upstream-<date>`; never use `--in-place`). It resolves the
   stripped paths and writes `mtalk/SYNC-REPORT.md`. Exit code 2 means content conflicts remain.
2. Resolve what remains by the changelog's rule for the owning feature. Every resolution serves
   the fork feature's **intent**, not just its old diff. Upstream's code is the base, never the
   finish line: after taking it, check that the feature still does what its changelog entry says
   (tests, or reading the code path end to end), and patch what upstream's version misses. This
   holds even when upstream "now does the same thing". A plain "take upstream" is a resolution only
   once that check passes. Report, per feature, how its intent is met on the new code. Defaults:
   - `pnpm-lock.yaml`: take upstream's, then `vp i`.
   - Translation catalogs: take upstream's, then re-apply the rename (`T3 Code` → `mTalk`).
   - Identity surfaces (`app.config.ts`, `package.json`, `pnpm-workspace.yaml`, server config):
     upstream's logic and dependencies, mTalk's names, IDs, port, paths, and stripped packages.
   - Anything else: start from upstream's version and re-apply the fork edit.
   - Upstream deleted a file the fork edited: find where the code moved and re-apply there.
     If the fork edit no longer maps onto upstream's code, stop and ask rather than guess.
3. Revert each commit listed in `mtalk/upstream-skips.txt` (the script only reminds you).
4. Set `apps/server/src/mtalk/upstreamVersion.ts` to upstream's `apps/server/package.json` version
   (`git show upstream/main:apps/server/package.json`), so compatibility policies keep applying.
5. Commit the merge as `chore(sync): merge upstream/main (<short sha>)`.

## 3. Verify

- `vp run check:mtalk` must pass.
- `vp run check:changed`. Compare failures with `main` before the merge; report only new ones.
  It diffs against whichever remote main is closest, which during a sync is `upstream/main`, so it
  skips tests beside files the fork never edited. Run the full `vp test run` once as well (mTalk has
  no CI behind `origin/main`) and fix what the fork made wrong, not only what the merge broke.
- Run every test file next to a conflicted file, and each changelog entry's "Still works when"
  check that can run from the command line.
- Checks that need the app (sidebar order, fleet Connect, multi-window) are listed for the user as
  not yet verified unless you ran them with `test-t3-app` or `test-t3-mobile`.

## 4. Review

Give a fresh, read-only reviewer the merge diff limited to conflicted files and files the fork has
edited, together with `mtalk/FORK-CHANGELOG.md`. Ask it one question per changelog entry: is this
feature still intact, and did a fork invariant regress. Upstream-only code was reviewed upstream;
do not re-review it. Fix real findings, then re-run the checks.

## 5. Hand back

- Update `mtalk/FORK-CHANGELOG.md`: the "Last synced" line, any entry whose files moved, and remove
  entries upstream made obsolete.
- Move resolved items in `mtalk/HUMAN-DECISIONS.md`; leave open ones for the user.
- Report: what came in, how each conflict was resolved, what the reviewer found, what is unverified.
- Leave the work on the sync branch. Merging to `main`, pushing, and publishing builds
  (`vp run release:mac`, `vp run update:ios`) each need the user's say-so.
- Before landing, merge `origin/main` into the sync branch: other sessions keep shipping fork work
  while a sync runs. Its conflicts follow the same intent rule, with the fork feature as the thing
  to re-apply on upstream's newer code. Translation catalogs: when both sides added a key, keep the
  real translation over an English placeholder (`i18n:check` only compares keys, so it won't
  notice). Land quickly once green, or `origin/main` moves again.
- `vp run update:mac` quits `/Applications/mTalk.app`, which hosts this session, and deletes the old
  app before copying the new one. Start it detached from the session (its own session ID, output to a
  log file) as the very last step, never as a child of this shell.

## Rules

- Never weaken an invariant to make a merge pass.
- Never write to `~/.t3`, and never kill processes by pattern; this session may be running inside
  the app being merged.
- Updating this Mac's app restarts the session's host. Do it last and only when asked.
