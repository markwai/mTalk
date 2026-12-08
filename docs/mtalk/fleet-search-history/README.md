# Fleet search and history: which system owns what

Status: **signed off 2026-12-07** (all recommended decisions D1–D7 approved; PR 1 in progress).
Owner note on D4: keep BigQuery as system of record for history/CLI/usage/`tll`, and add an optional setup helper in mTalk Settings / Your mTalk App docs so other users can configure BigQuery history export cleanly.

## Problem & Goal

Goal #4 work (cross-Mac session search, history, "who is on a PR", and `tll` review analytics) is
spread over systems that were built separately and overlap:

- `fleet-index.sqlite`, the fork's own search index and mirror inside mTalk.
- BigQuery project `markwai-agent-history` (datasets `agent_history` and `tll`), fed by
  `~/.agent-config/scripts/ship.ts`.
- The private GitHub config repo `markwai/mtalk-config`.

The owner's directive: "#4 should be aligned. if fleet-index.sqlite works then let's use. else if
BigQuery is good or github config then let's use that."

**Goal:** every Goal #4 question has exactly one system that answers it, the owner knows which, and
nothing is built twice.

**Out of scope:** the project parity view ([project-parity](../project-parity/README.md)), the
Limits view ([fleet-usage](../fleet-usage/README.md)), and any change to how `agent-config` runs
its digest, sidebar or review queue.

## Short answer

1. **`fleet-index.sqlite` does not work as the cross-Mac system today.** On this Mac it holds only
   this Mac. The cause is not a network fault: the mirror pulls only from peer links, this Mac has
   none, and nothing creates them from the fleet list
   ([Why `fleet_peers` has one row](#why-fleet_peers-has-one-row)). If links were added today the
   mirror would lose most rows on first sync and then delete the rest
   ([F2 and F5](#bugs-and-gaps-in-fleet-indexsqlite)).
2. **It cannot become the single system cheaply.** It indexes mTalk threads only: 827 threads here
   against 12,158 Claude Code and Codex sessions BigQuery holds for this Mac over the same 28 days.
   It has no usage, cost, models, session branches, PR links or `tll` data. Making it the one system
   means rebuilding agent-history and `tll` inside mTalk.
3. **BigQuery is good and stays the system of record** for history, standalone and delegated CLI
   sessions, usage, the "who is on a PR" fallback and `tll`. It works today on all three Macs,
   costs nothing at this size, and answers while any Mac is asleep.
4. **`mtalk-config` is the right home for the fleet list and small fleet-wide choices only.** It is
   the wrong place for index or history data.
5. **One use case has no working owner:** seeing hits from a Mac that is asleep inside the app,
   phone included. That is the only job left for `fleet-index.sqlite`. The recommendation is to keep
   it for that job alone and fix it in two PRs, with one always-on Mac as the search host. The
   alternative is to remove the mirror. That choice is [D1](#open-decisions).

## Upstream Prior Art

Searched `pingdotgg/t3code` PRs, issues, Ideas discussions and `upstream/main` (`3e9ce2748b`,
2026-12-07) on 2026-12-07.

| Item                                                                                                                                                                                        | State                       | What it is                                                                                                                                                                               | Use here                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Thread message search: migration `069_ThreadMessageSearch`, `apps/server/src/orchestration-v2/ThreadSearch.ts`, `packages/client-runtime/src/state/threadSearch.ts`, MCP `t3_thread_search` | merged, already in the fork | An FTS5 index of user and assistant message text inside `statev2.sqlite`. Clients ask every connected machine and merge. Skips archived and subagent threads (`ThreadSearch.ts:303-308`) | **Already the in-app search for reachable Macs.** `fleet-index.sqlite` duplicates its local half                             |
| t3code#47191                                                                                                                                                                                | merged 2026-12-05           | Multi-environment search no longer flooded by subagents and delegates; fair ordering between fast and slow machines                                                                      | Adopted (in the fork)                                                                                                        |
| Discussion #31289                                                                                                                                                                           | open idea, 0 comments       | Opt in to archived and subagent threads; search all linked environments in one call                                                                                                      | Would cover archived threads. Still live only: nothing for a machine that is asleep                                          |
| Session import: `apps/server/src/project/AgentSessionScanner.ts`, `AgentSessionImporter.ts`; t3code#48110, #35131, #46446, #50574                                                           | merged base, fixes open     | Imports Claude Code, Codex and Pi sessions from disk as threads, once, per project, on request                                                                                           | Not a continuous index. #48110 records that SDK-started sessions outnumber a person's own by far (794 of 856 in one project) |
| Discussion #37861                                                                                                                                                                           | open idea                   | "External sessions": list sessions run outside the app and open one as a thread                                                                                                          | No code to adopt. Same gap as ours for standalone sessions                                                                   |
| t3code#48064                                                                                                                                                                                | open                        | A PR's "linked from N threads" count includes threads on other connected machines                                                                                                        | The app-side view of "who is on a PR"; comes for free when merged                                                            |
| t3code#51000                                                                                                                                                                                | open, experimental          | Group related threads across projects and machines                                                                                                                                       | Not search                                                                                                                   |
| t3code#50080                                                                                                                                                                                | open                        | Keep managed Codex sessions out of `~/.codex/sessions`                                                                                                                                   | **Watch.** If merged, app-run Codex sessions may stop reaching the folder agent-history reads                                |

Nothing upstream, merged or open, mirrors another machine's threads so they can be found while that
machine is asleep, and nothing indexes sessions run outside the app continuously.

## What exists today

Every number below was read on 2026-12-07 from this Mac (`marks-mbp`), read-only.

### 1. Upstream thread search (in the fork, unchanged)

- Index: `orchestration_v2_message_search` in `statev2.sqlite` (3.17 GB; 831 threads, 17,758
  messages, 151,014 turn items).
- Surfaces: command palette, sidebar, composer `@` mentions, mobile thread list, and agents through
  `t3_thread_search`, which can target a linked machine.
- Limits: connected machines only; archived and subagent threads are left out; tool calls are not
  searched.

### 2. `fleet-index.sqlite` (fork)

Code: `apps/server/src/mtalk/fleet/`. File: `~/.mtalk/userdata/fleet-index.sqlite`, 246.6 MB.

| Fact             | Value                                                                                                                                         | Where                                   |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Threads          | 827, all from this Mac; 785 settled, 0 archived, 815 with a branch                                                                            | `fleet_threads`                         |
| Items            | 92,450: 74,727 tool-call summaries, 14,066 assistant, 3,657 user; 35.7 MB of text                                                             | `fleet_items`                           |
| Disk per item    | about 2.7 KB. Text is stored twice (`fleet_items` 70 MB, FTS content 81 MB) plus 27 MB of FTS index and about 67 MB of other indexes and maps | `dbstat`                                |
| Growth this week | about 15,000 items and 5.8 MB of text a day, about 40 MB a day on disk                                                                        | items by day, Dec 3 to 7                |
| Peers            | 1 row, this Mac                                                                                                                               | `fleet_peers`                           |
| Config           | no row, so defaults: role `mirror`, cap 100 MiB, pull every 60 s                                                                              | `fleet_config`, `FleetIndexDb.ts:26-36` |
| Repos            | 8, all present on this Mac only                                                                                                               | `fleet_repos`, `fleet_repo_presence`    |

What it reads: only mTalk's own thread tables (`FleetIndexer.ts:203-344`). Per thread it keeps the
title, project, repository, branch, archived and settled. Per item it keeps user and assistant text
(first 4,000 characters) and a tool-call summary (600 characters).

| Asked in the brief                                     | Answer                                                                                                                                        | Evidence                                   |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| Standalone Claude Code or Codex sessions outside mTalk | No                                                                                                                                            | Reads `orchestration_v2_projection_*` only |
| Subagent and delegated threads                         | No, skipped on purpose                                                                                                                        | `FleetIndexer.ts:226-233`                  |
| Git branches                                           | The thread's branch only. No session branch, no worktree path                                                                                 | `FleetIndexer.ts:236-239`                  |
| PR URLs                                                | Not as a field. A URL is found only if it appears in a title or message. The thread's own PR links (21 of 831 threads have them) are not read | `fleet_threads` columns                    |
| Token or cost usage, model, provider                   | No                                                                                                                                            | Schema, `FleetIndexDb.ts:127-215`          |
| `tll` findings                                         | No                                                                                                                                            | Same                                       |

How a peer sync works:

- Pull only. A Mac whose role is `mirror` asks each **peer link** for
  `GET /api/mtalk/fleet/feed?since=<cursor>` once a minute (`FleetService.ts:251-351`). The route
  admits peer-link sessions only (`FleetFeedHttp.ts:40-43`).
- One page per peer per minute: up to 500 threads and 2,000 items (`FleetIndexDb.ts:692-725`).
- Each poll first probes every stored address of the peer, and the peer re-scans its own threads
  before answering (`FleetService.ts:402`). The reply always carries the whole repo list.
- **Peer asleep:** the pull fails, the peer is marked unreachable, and its rows stay. Search still
  returns them with `reachable: false` and the last sync time.
- **Mirror asleep:** nothing happens. It resumes from its cursor on wake.
- **Two laptops that are never awake together never exchange anything.** A feed exports only the
  answering Mac's own rows (`FleetIndexDb.ts:700`, `:721`), so an always-on Mac cannot relay.

Cost if it worked as designed (every Mac mirrors every other):

- Storage: every mirror holds a copy of every peer at about 2.7 KB per item. This Mac alone adds
  about 40 MB a day at this week's rate, with no time limit on local rows.
- Bandwidth: small. About 6 to 8 MB a day from this Mac per mirror, and about 45 MB for a first
  sync. An idle fleet of three is 8,640 polls a day, through the Cloudflare tunnels unless the Macs
  share a LAN (a tunnel URL is the only endpoint each Mac publishes today).

### 3. BigQuery `markwai-agent-history` (agent-config)

Sizes read from table metadata: `agent_history` 1,103 MB (`events` 2,364,986 rows and 1,031 MB,
`session_events` 39,731 rows and 71 MB, `signals_log` 1,911 rows and 1.2 MB); `tll` 73 MB
(`review_findings` 30,840 rows and 69 MB). Total 1.18 GB of a free 10 GB.

What it holds: every Claude Code and Codex transcript on each Mac (`~/.claude/projects`,
`~/.codex/sessions`, `~/.codex/archived_sessions`; `agent-history/src/ingest.ts:24-29`), as turns
with host, client, cwd, git repo and branch, model, tokens and reported cost, plus proxy usage
sums. Text is redacted on the Mac before upload (best effort). Not held: thinking, tool results,
images, and sessions of other providers (the current ingest lists Claude Code and Codex only).

Sessions with a turn in the last 28 days, by Mac:

| Mac       | Claude Code | Codex |
| --------- | ----------- | ----- |
| marks-mbp | 9,165       | 2,993 |
| m1        | 664         | 442   |
| m2        | 232         | 193   |

On this Mac's disk over the same 28 days: 9,159 of 9,172 Claude transcripts were started by the app
(`entrypoint: t3-code`, which mTalk and T3 Code both report) and 13 were not. Of 1,813 Codex
sessions, 819 were started by the app and 994 by `codex exec`. So the gap between 827 indexed
threads and 12,158 sessions is mostly subagents, delegates and `codex exec` runs, not a person
typing in a terminal.

Writers, all in `scripts/ship.ts` (launchd, every 5 minutes, on each Mac; last run here exited 0 at
07:33 UTC):

| Step                          | Writes                     | Notes                                                                    |
| ----------------------------- | -------------------------- | ------------------------------------------------------------------------ |
| `agent-history/src/ingest.ts` | `events`, `session_events` | Free load jobs. No network call when nothing is new                      |
| `tll/src/ship.ts`             | the `tll` tables           | From the local write-ahead log in `~/.agents/tll/events/`                |
| `scripts/signal.ts` `flush()` | nothing in BigQuery        | Sends spooled signals to the `mark-signals` Worker and checks its health |
| `signals/src/export.ts`       | `signals_log`              | Drains the Worker's export queue, then acknowledges it                   |

Readers found in code:

| Reader                                                  | Where                                                                          | Reads                                                                                                                                                                                     |
| ------------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `query-fleet` skill                                     | `skills/query-fleet/query.ts`                                                  | Ad hoc SQL: `search_turns`, `v_sessions`, `v_turns`, `v_daily_usage`, `v_proxy_usage`; about 350 MB a search                                                                              |
| Digest "who is on a PR"                                 | `src/core/history.ts`, `history-sql.ts`, called from `src/tasks/digest.ts:494` | Sessions on a PR's head branch, babysit prompts, `watch_pull_request` calls, sessions in the same worktree. Read only when a fixable PR has no thread owner; 256 MiB a query, 8 GiB a day |
| Sidebar charts                                          | `sidebar/hub/usage.ts` through `budget.ts`                                     | `usage_events` (7 days) and `v_proxy_usage` limits (8 days), on a click, cached 60 minutes                                                                                                |
| `tll`                                                   | `tll/src/query.ts`, `retro.ts`, `replay.ts`, `backfill.ts`                     | The `tll` views, joined to `agent_history.v_sessions` by branch                                                                                                                           |
| Agents following the "check who's already on a PR" rule | `~/.claude/CLAUDE.md`                                                          | `v_sessions.git_branch`                                                                                                                                                                   |

`agent-history/README.md` also lists "hub goals" and `pr-desk` as readers. In code only the charts
use the hub's budget, and `skills/pr-desk/SKILL.md:17` says it reads the Worker snapshot with no
BigQuery call. No reader of `signals_log` was found: today it is a write-only archive.

Limits: 5-minute lag; needs the network; the project caps reads at 30 GiB a day, so it cannot serve
search-as-you-type; no screen in any app, phone included; transcripts leave the Mac for Google.

### 4. The `mark-signals` Worker (agent-config)

"Who is on a PR" is answered mainly here, not in BigQuery. Each Mac's heartbeat carries its mTalk
and T3 Code threads with their PR links, watches and pending questions
(`src/tasks/heartbeat.ts:63`, `src/core/t3.ts:102`). The Worker keeps each Mac's last complete
report, so an asleep Mac still counts for seven days (`src/shared/pr/owners.ts`). BigQuery is the
fallback for sessions no thread claims.

### 5. `markwai/mtalk-config` (fork)

`FleetProfileService.ts` syncs every 5 minutes through the GitHub Contents API: `profile.json` (the
owner), one `environments/<id>.json` per Mac (label, platform, addresses), and the usage-host file.
Three Macs are published. Each change is a commit. iOS cannot write to it, and extra fields in the
owner file are wiped by the next sync, so a new setting needs its own file (both from
[fleet-usage](../fleet-usage/README.md)).

It also carries sign-in between Macs: a Mac signed in as the owner can ask another fleet Mac for a
pairing code (`FleetAuthHttp.ts`), including a `peer-link` one (`:59-66`).

## Capability matrix

| Use case                                | Upstream thread search                   | `fleet-index.sqlite` today                                               | `fleet-index.sqlite` if fixed | BigQuery                        | Worker     | `mtalk-config`            |
| --------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------ | ----------------------------- | ------------------------------- | ---------- | ------------------------- |
| Find a thread in the app, Mac reachable | **Yes**                                  | Duplicate, plus tool-call text and archived threads                      | Same                          | No screen                       | No         | No                        |
| Find a thread in the app, Mac asleep    | No                                       | **No** (0 peers)                                                         | **Yes**                       | No screen                       | No         | No                        |
| Same, from the phone                    | Yes when reachable                       | No, and only through the phone's first Mac (`FleetSearchSection.tsx:27`) | Yes                           | No                              | No         | No                        |
| Agent searches history (`/query-fleet`) | Threads on linked, awake Macs            | Threads on this Mac                                                      | mTalk threads on all Macs     | **Yes**, all sessions, all Macs | No         | No                        |
| Read a whole past session               | Open the thread                          | Snippets only                                                            | Snippets only                 | **Yes** (`v_turns`)             | No         | No                        |
| Standalone and delegated CLI sessions   | No                                       | No                                                                       | No                            | **Yes**                         | No         | No                        |
| Who is on a PR                          | Linked-thread count (t3code#48064, open) | No fields for it                                                         | No, unless rebuilt            | Fallback                        | **Yes**    | No: changes by the minute |
| `tll` review metrics                    | No                                       | No                                                                       | No                            | **Yes**                         | No         | No                        |
| Tokens, cost, proxy limits over time    | No                                       | No                                                                       | No                            | **Yes**                         | No         | No                        |
| Works while Macs are asleep             | No                                       | No                                                                       | Yes, for Macs it synced       | **Yes**                         | Yes        | Yes                       |
| Works with no network                   | Yes, locally                             | Yes, locally                                                             | Yes                           | No                              | No         | No                        |
| Which Macs are in the fleet             | No                                       | No (uses peer links)                                                     | From `mtalk-config`           | Host names only                 | Heartbeats | **Yes**                   |

## Why `fleet_peers` has one row

1. The mirror asks `PeerLinks.names` for its peers (`FleetService.ts:265`). It never reads the fleet
   list from `mtalk-config`.
2. `peer_environment_links` in this Mac's `statev2.sqlite` has **0 rows**. Linked environments is on
   and the role is `mirror`, so with no links the loop does nothing and logs nothing.
3. The fleet list has three Macs, and this Mac's apps are connected to them. A client connection is
   not a peer link.
4. The only code that creates a peer link from the fleet list is the Connect button in the web
   panel (`RemoteFleetPanel.tsx:477-530`). It returns before linking when the window is already
   connected to that Mac (`:480`), and it ignores a failed link (`:518`). A Mac connected before
   that step existed, or by any other route, never gets a link.
5. A link is one-way. A full mesh of three Macs needs six, each made from that Mac's own window.

This is problem C8 from [project-parity](../project-parity/README.md), now confirmed: its "Not
verified" line "whether Mark's machines are all linked to each other" is answered for this Mac, and
the answer is none. The repo catalog's "present on" column is empty across Macs for the same reason.

## Bugs and gaps in `fleet-index.sqlite`

Found by reading the code and this Mac's data. None was reproduced by running a second server.

| #   | Problem                                                                                                                                                                                                                                                                                                                                            | Evidence                                         | Needed for the recommended build |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | -------------------------------- |
| F1  | No peers: links are made by hand, one way, and one button skips most cases                                                                                                                                                                                                                                                                         | Above                                            | **Yes**                          |
| F2  | **First sync loses most items.** A page limits threads and items separately but returns one cursor, the newest time over both (`FleetIndexDb.ts:755-761`). Thread #500 here is dated Dec 6 and item #2,000 is dated Nov 17, so the first page would skip 61,874 of 92,450 items for good                                                           | `FleetIndexDb.ts:692-761`                        | **Yes**                          |
| F3  | Rows sharing the page's last timestamp are dropped (`updated_at > since` with a limit). Up to 5 items share one here                                                                                                                                                                                                                               | `:700`, `:721`                                   | **Yes**                          |
| F4  | One page per minute, no loop until caught up                                                                                                                                                                                                                                                                                                       | `FleetService.ts:283-345`                        | **Yes**                          |
| F5  | **The size cap deletes the mirror.** It measures the whole file, local rows and WAL included (`:953`), deletes only other Macs' rows, 500 a cycle (`:910-917`), and the file never shrinks. This Mac's own rows are 246 MB against a 100 MiB cap, so every cycle would delete the 500 oldest mirrored items, and the cursor never brings them back | `FleetIndexDb.ts:905-951`, `FleetService.ts:349` | **Yes**                          |
| F6  | No relay: laptops that are never awake together never sync                                                                                                                                                                                                                                                                                         | `:700`, `:721`                                   | Solved by a search host          |
| F7  | Deletes never travel: a deleted thread stays in every index (the search-side twin of C1)                                                                                                                                                                                                                                                           | Only upserts in `ingestFeed`                     | Later                            |
| F8  | Wrong repository on forks: the key comes from the `upstream` remote when one exists (`RepositoryIdentityResolver.ts:140-152`, used at `FleetIndexer.ts:170`), and the host is dropped (C3). This checkout is indexed as `pingdotgg/t3code`; mWhisper as `getdictus/dictus-ios`                                                                     | `fleet_repo_presence` rows                       | Yes, with project-parity PR 4    |
| F9  | Local rows duplicate upstream's message index and grow without limit                                                                                                                                                                                                                                                                               | 246 MB for 28 days                               | Later ([D5](#open-decisions))    |
| F10 | A peer link made for the fleet is full access, for a read-only feed                                                                                                                                                                                                                                                                                | `FleetAuthHttp.ts:59-66`                         | **Yes** ([D3](#open-decisions))  |
| F11 | Phone and palette ask only the device's first Mac; if it is asleep there are no fleet results                                                                                                                                                                                                                                                      | `FleetSearchSection.tsx:27`                      | **Yes**                          |
| F12 | `indexUpdatedAt` in a search result is the current time, not the index's                                                                                                                                                                                                                                                                           | `FleetService.ts:372`                            | With PR 1                        |
| F13 | A renamed thread keeps its old title on older item rows                                                                                                                                                                                                                                                                                            | `ingestFeed`                                     | Later                            |
| F14 | The pull interval is read once at start; a change needs a restart                                                                                                                                                                                                                                                                                  | `FleetService.ts:640`                            | With PR 1                        |

C1 to C8 from project-parity, for search: C8 is F1. C3 is part of F8. C1 has a search twin, F7. C2,
C4, C5, C6 and C7 concern the repo catalog and clone only and do not block search.

## Options Considered

| Option                                           | What it means                                                                                                                                                                                        | For                                                                                                                                         | Against                                                                                                                                                                                                                                                                          |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. `fleet-index.sqlite` is the one system        | Ingest CLI transcripts, usage and `tll` into it; add PR fields; give agents SQL over it; fix F1 to F14; retire BigQuery                                                                              | Local-first. One store. No Google                                                                                                           | Rebuilds agent-history and `tll`. About 6 GB a Mac for today's 2.36 M events at the current 2.7 KB a row, copied to every Mac. Needs its own merge across Macs. No copy while every Mac is off. The digest, sidebar, pr-desk, `query-fleet` and `tll` retro all change. Many PRs |
| B. BigQuery is the one system; remove the mirror | Delete the indexer, feed, mirror, `mtalk_fleet_search`, the palette "Fleet Mirror" group and the mobile section. Keep the repo catalog with a repos-only feed. In-app search is upstream's           | Smallest. Deletes code and 246 MB a Mac. One history store                                                                                  | No in-app hits from an asleep Mac, on any device. BigQuery cannot fill that gap: 350 MB a search against a 30 GiB daily cap                                                                                                                                                      |
| **C. Clean split, mirror on one search host**    | BigQuery for history and analysis (unchanged). Upstream search for reachable Macs (unchanged). `fleet-index.sqlite` only for asleep Macs, fixed, on one always-on Mac. `mtalk-config` names that Mac | Every use case has one owner. Only one Mac stores the mirror. The phone works while the laptops sleep. Unblocks the repo catalog for agents | Two search indexes remain, with different jobs. Two PRs of sync code in the fork                                                                                                                                                                                                 |
| D. Put history or the index in `mtalk-config`    | Files per Mac in the GitHub repo                                                                                                                                                                     | Readable with every Mac off                                                                                                                 | A commit per change, a 5-minute sync, no query, repo growth, iOS cannot write. Not a database                                                                                                                                                                                    |

**Recommendation: C**, with B as the fallback if the owner does not want asleep-Mac hits in the app
([D1](#open-decisions)).

By the directive's own test: `fleet-index.sqlite` does not work for cross-Mac history, so it is not
used for that. BigQuery is good, so it is. `mtalk-config` is good for the fleet list and the search
host choice, so it is used for those.

## Decision (proposed)

### Who owns what

| Job                                                                        | Owner                                   | Change           |
| -------------------------------------------------------------------------- | --------------------------------------- | ---------------- |
| Find a thread in the app on a reachable Mac                                | Upstream thread search                  | None             |
| Find a thread in the app on an asleep Mac                                  | `fleet-index.sqlite` on the search host | Fix (PR 1, PR 2) |
| History for agents, standalone and delegated sessions, read a past session | BigQuery, through `query-fleet`         | None             |
| Who is on a PR                                                             | Worker heartbeats, BigQuery fallback    | None             |
| `tll` review metrics                                                       | BigQuery `tll`                          | None             |
| Tokens, cost, limits over time                                             | BigQuery                                | None             |
| Live limits                                                                | mTalk Limits view                       | None             |
| Fleet list, usage host, search host                                        | `mtalk-config`                          | One new file     |

mTalk itself still never reads or writes BigQuery, so the fork stays local-first with zero
telemetry. `agent-config` keeps its uploads.

### What users will hit

| #                                                                | Action or case                                                            | What happens                                                                                                           | When       | Who chose       | Type        | Why                                             |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ---------- | --------------- | ----------- | ----------------------------------------------- |
| **Outcome 1: a thread on an asleep Mac can be found in the app** |                                                                           |                                                                                                                        |            |                 |             |                                                 |
| 1                                                                | Search in the palette, sidebar or phone; the thread is on a reachable Mac | Upstream search answers, as today                                                                                      | no change  | already existed | consequence | It is live and already on every client          |
| 2                                                                | Same search; the thread is on a Mac that is asleep                        | A hit under "Other Macs", with the Mac's name, "asleep" and when it last synced                                        | this build | agent chose     | decision D1 | The only gap no system covers                   |
| 3                                                                | Open that hit                                                             | The app says the Mac is asleep; the thread opens once it wakes. The snippet is readable now                            | this build | agent chose     | consequence | The mirror holds snippets, not threads          |
| 4                                                                | The search host itself is unreachable                                     | "Other Macs" shows what the device's own Mac has, usually nothing, and says the search host is offline                 | this build | agent chose     | consequence | One host is the trade for one copy              |
| 5                                                                | Phone, with every laptop asleep                                           | Works through the search host                                                                                          | this build | agent chose     | decision D2 | The phone holds no index                        |
| 6                                                                | A new Mac joins the fleet                                                 | The search host starts mirroring it within about 5 minutes with nothing to click                                       | this build | agent chose     | decision D3 | Hand-made links are why there are 0 peers       |
| 7                                                                | A Mac has more history than the host's cap                                | The oldest mirrored rows for that Mac go first; the search says how far back it reaches                                | this build | agent chose     | decision D6 | Bounded disk on the host                        |
| 8                                                                | Settings → Environments                                                   | Shows which Mac is the search host and, per Mac, rows mirrored, last sync and any error; the host can be changed there | this build | agent chose     | consequence | A way to see it and a way out                   |
| 9                                                                | Agent calls `mtalk_fleet_search`                                          | Same hits as the app, from the search host                                                                             | this build | already existed | consequence | One service method for people and agents        |
| 10                                                               | Hit on a subagent or delegated thread                                     | None; they are not indexed                                                                                             | never      | already existed | consequence | Same rule as upstream search; BigQuery has them |
| 11                                                               | Hit on a session run in a terminal outside mTalk                          | None                                                                                                                   | never      | agent chose     | decision D4 | BigQuery has them                               |
| 12                                                               | A deleted thread still appears from the mirror                            | Still happens                                                                                                          | later      | agent chose     | consequence | F7; rare, and the hit says it is unavailable    |
| 13                                                               | Tool-call hits on the device's own Mac                                    | As today                                                                                                               | no change  | already existed | decision D5 | Kept until local rows are dropped               |
| **Outcome 2: history and analysis keep one owner**               |                                                                           |                                                                                                                        |            |                 |             |                                                 |
| 14                                                               | "query fleet"                                                             | BigQuery, as today                                                                                                     | no change  | user asked      | decision D4 | It works and covers every session               |
| 15                                                               | Who is on a PR                                                            | Worker heartbeats, then BigQuery, as today                                                                             | no change  | agent chose     | decision D7 | Already cross-Mac and already survives sleep    |
| 16                                                               | `tll` queries and retro                                                   | BigQuery `tll`, as today                                                                                               | no change  | user asked      | consequence | Follows D4                                      |
| 17                                                               | `ship.ts` every 5 minutes                                                 | Unchanged                                                                                                              | no change  | agent chose     | consequence | Follows D4; see below                           |
| 18                                                               | A search-as-you-type box over BigQuery inside mTalk                       | Not built                                                                                                              | never      | agent chose     | consequence | 350 MB a search against a 30 GiB daily cap      |

### PR plan

Two PRs. Fleet code stays in the fork-only folders.

**PR 1. The mirror is correct (server and contracts).**

- Feed paging: threads and items each page by `(updated_at, id)`, with their own cursor and a
  "more" flag. The mirror loops until caught up, with a per-cycle page limit (F2, F3, F4).
- Version skew: a new mirror reading an old Mac's feed moves its cursor only to the older of the
  two list ends when either list is full, so nothing is skipped before that Mac updates.
- Size cap counts mirrored rows only and removes the oldest rows of the largest peer first (F5).
- Repository key comes from one shared function, the same one project-parity PR 4 needs (F8).
- `indexUpdatedAt` reports the index's real time; the interval is read each cycle (F12, F14).
- Proof: `Fleet.test.ts` cases built from this Mac's shape (600 threads, 3,000 items with skewed
  times; local rows above the cap). Each fails before the fix.

**PR 2. Peers come from the fleet, and one Mac is the search host (server, contracts, shared client
code, web settings, mobile).**

- `search-host.json` in `mtalk-config`, written and read the way the usage host is
  (`apps/server/src/mtalk/usage/hostFile.ts`).
- The search host lists the fleet's Macs from the profile and gets a feed credential from each
  through the existing GitHub-verified exchange, with a new read-only purpose that admits the feed
  route only (F1, F10). Other Macs stop mirroring. The per-Mac `mirrorRole` setting goes away.
- Fleet search in `packages/client-runtime/src/mtalk/fleet.ts` asks the search host when the device
  is connected to it, otherwise the device's own Mac (F11). Web and mobile both use that code.
- Settings → Environments shows and changes the host and the per-Mac sync state. Mobile shows it.
- Copy goes through the web and mobile translation catalogs. If the `mtalk_fleet_search`
  description changes, the `evals/` cases for it run first.
- Proof: three dev servers on this Mac standing in for three Macs, each on a **copy** of
  `statev2.sqlite`. Stop one, then find its thread from the web palette and the iOS simulator.

**Left to staging:** a real sleep and wake of a laptop against m1 through the tunnels. It cannot be
shown with dev servers on one Mac.

**Expected cost on the host:** about 40 MB a day from `marks-mbp` at this week's rate and much less
from m2, so about 1.2 GB a month before the cap. Tool-call summaries are 81% of the rows.

**Surfaces checked.** Entry points: palette, sidebar and mobile search, Settings; no keybinding.
Clients: web, desktop (same page), mobile. Providers: none involved. Agents: `mtalk_fleet_search`.
Contracts: feed payload and one fleet-auth purpose, both optional additions. Reverse states: change
or clear the search host; a Mac that leaves the fleet is dropped from the mirror. Connection modes:
the host reaches peers over the addresses they publish (tunnel today). Languages: new copy on web
and mobile. Docs: this file and the workstream table when it ships.

### If the owner picks B instead

One PR: remove `FleetIndexer`'s thread and item scan, the search and mirror paths,
`mtalk_fleet_search` and its eval cases, the palette "Fleet Mirror" group and
`FleetSearchSection.tsx`. Keep the repo catalog, its tools and a repos-only feed, because
project-parity PR 4 and 5 depend on them. Drop the item tables and vacuum once to give back about
246 MB a Mac. F1 still has to be fixed for the catalog, so the peer-from-fleet part of PR 2 is
needed either way.

## BigQuery and `ship.ts`: keep, with nothing to migrate

Under the recommendation nothing is retired and nothing moves. `fleet-index.sqlite` replaces none of
BigQuery's readers: it has no session branches, watch calls, tokens, models or `tll` tables.

If BigQuery were retired anyway, this is what each part needs:

| Part                             | If `ship.ts` or BigQuery stops                                                                                                                                                                      |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `query-fleet`                    | No history search. Needs a new store with the same views (option A)                                                                                                                                 |
| Digest "who is on a PR" fallback | Unclaimed fixable PRs become "owners not checked" and the digest starts no babysits (`pr-digest/LIFECYCLE.md`)                                                                                      |
| Sidebar charts                   | Empty after the 60-minute cache                                                                                                                                                                     |
| `tll`                            | The local log keeps recording; nothing ships; retro, replay and the views stop                                                                                                                      |
| `mark-signals` delivery          | **Keeps working.** The hourly list, DMs and `/prs` never read BigQuery                                                                                                                              |
| `mark-signals` spool             | `flush()` runs from `ship.ts`. Without it a spooled event waits for the next emit, and the 30-minute Worker outage DM stops                                                                         |
| `mark-signals` storage           | **Grows without limit.** The Worker deletes a record only after the export acknowledges it and 30 days pass (`worker/src/core.ts:380-391`; "Unacknowledged rows never expire", `signals/README.md`) |

So `ship.ts` cannot simply be switched off. The least it must keep is `flush()` and something that
acknowledges the Worker's export, or the Worker's retention must change to time only. Both are
`agent-config` changes and neither is proposed here.

One thing to watch: t3code#50080 (open) moves app-run Codex sessions out of `~/.codex/sessions`.
When a sync brings it in, check that agent-history still sees them.

## What belongs in `mtalk-config`

| Data                                         | Belongs           | Why                                                                                                                                  |
| -------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Fleet list and addresses                     | Yes (there today) | Small, changes rarely, must be readable while Macs are off                                                                           |
| Usage host                                   | Yes (there today) | A fleet-wide choice                                                                                                                  |
| Search host                                  | Yes (PR 2)        | Same kind of choice; follows README goal 4, "which Mac owns each fleet-wide job"                                                     |
| Repo catalog (which repos the fleet expects) | Maybe, later      | Three copies exist today: `fleet_repos` on each Mac, `repos.json` and `fleet.json` in agent-config. Left to project-parity D2 and D9 |
| Search index, mirrored rows, transcripts     | No                | A commit per change, no query, repo growth                                                                                           |
| Who is on a PR                               | No                | Changes by the minute; the Worker has it                                                                                             |
| `tll` data, usage history                    | No                | Analysis data; BigQuery                                                                                                              |
| Keys and tokens                              | Never             | BigQuery keys stay in Doppler                                                                                                        |

## Open decisions

Each is the owner's to make. The first option is the recommendation.

| #   | Decision                                                                         | Recommend                                                                                         | Alternative, and what changes                                                                                                                              |
| --- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Should the app show hits from a Mac that is asleep?                              | Yes: keep `fleet-index.sqlite` for this one job and fix it (2 PRs)                                | No: remove the mirror and fleet search (1 PR, option B). Search covers reachable Macs only; history on asleep Macs is reached by "query fleet"             |
| D2  | Where the mirror lives                                                           | One search host, the always-on Mac (m1), named in `mtalk-config`                                  | Every Mac mirrors every other. Works with m1 off, but three copies, six links and no relay between laptops                                                 |
| D3  | How Macs get access to each other's feed                                         | Automatically from the fleet list, with a read-only credential that opens the feed only           | Keep hand-made full-access peer links. Nothing new to build, but it is why there are 0 peers, and a full-access link lets agents on one Mac act on another |
| D4  | The system of record for history, standalone sessions, usage and `tll`           | BigQuery, unchanged; mTalk never talks to it                                                      | Move it into mTalk (option A): local-first and no Google, at the cost of rebuilding agent-history and `tll` and several GB a Mac                           |
| D5  | This Mac's own rows in `fleet-index.sqlite` (246 MB, duplicates upstream search) | Keep for now; later serve the feed straight from `statev2.sqlite` and store only other Macs' rows | Drop them in PR 1. Saves the disk at once but removes tool-call hits on the device's own Mac                                                               |
| D6  | How far back the mirror reaches                                                  | A size cap on the host, 2 GiB by default, oldest first per Mac                                    | A time window (90 days), or leave tool calls out of the mirror: about a fifth of the size, but no command or path hits for asleep Macs                     |
| D7  | Who is on a PR                                                                   | Stays with the Worker heartbeats and the BigQuery fallback in agent-config                        | Add PR links and run state to the fleet feed and answer inside mTalk. A third copy of data the Worker already has                                          |

## Found along the way

- The repo catalog has no cross-Mac data today, for the same reason as F1. Project-parity's option B
  and its PR 4 and 5 help agents only after peers exist.
- `agent-history/README.md` lists "hub goals" and `pr-desk` as BigQuery readers; neither was found
  reading it in code.
- `signals_log` has no reader. It is kept only so the Worker can release its records.
- `fleet-index.sqlite` has no time limit on local rows and grows about 40 MB a day on this Mac.

## Not verified

- Nothing was run against a second mTalk server. F2 to F5 come from reading the code and measuring
  this Mac's rows; none was reproduced.
- `Fleet.test.ts` has one mirror test (`:126`). It was not run and its body was not audited.
- m1 and m2 were not inspected. Their peer links, fleet index sizes and ship logs are unknown.
  BigQuery's newest session turn is from today for m1 and from Dec 5 for m2.
- Why this Mac has no peer link is shown by the code path and the empty table, not by a record of
  what was clicked.
- Who starts the 994 `codex exec` sessions was not traced. They are assumed to be reviewers and
  builders launched outside the app.
- `scripts/agy-usage.ts`, `scripts/cliproxy-usage.py` and most of `tll/src` were not read line by
  line. Their roles are taken from the READMEs.
- Whether the fleet-auth exchange can issue a credential limited to one route was not checked. D3
  assumes a new purpose can be added beside `client` and `peer-link`.
- Whether a client can tell that the search host is connected, the way it does for the usage host,
  was not checked.
- The cost figures use one heavy week (Dec 3 to 7), the first week mTalk was the main app.
- Upstream discussions were searched by keyword; one using other words could have been missed.
- The pre-ask council check and a prototype were not run. This pass was told not to start other
  agents and to change no source.
- Two read-only BigQuery queries were run for this doc: table metadata, and sessions by host, which
  billed 287 MB of the day's 30 GiB.
