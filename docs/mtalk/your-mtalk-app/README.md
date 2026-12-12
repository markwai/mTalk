# Your mTalk App: fleet jobs and a Settings chat

Status: **signed off 2026-12-07** (direction + Phase 0 + Phase 1 approved; Phase 1 PR 1 in progress).
Signed-off decisions: D1/D2 mTalk runs one-Mac jobs via small fork-only runner supporting both prompt threads and plain scripts; D3 no automatic failover (show asleep + Move); D4 synced job edits pause until approved on owner; D5 3-tier Settings chat safety; D6 Settings chat edits the Mac it is opened on; D15 start with Phase 0 + Phase 1. Also add a BigQuery history setup helper in mTalk Settings / Your mTalk App docs (from fleet-search-history D4).

## Problem & Goal

README goal 4 is a graphical fleet manager: see every Mac, see which Mac owns each fleet-wide job,
and change that with a click. Today that work lives outside mTalk, in three places:

| Place                                                | What it does today                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent-config` (the owner's private automation repo) | `fleet.json` names the Macs, their roles and which Mac owns each one-Mac job. A launchd job (`fleet.tick`, every 60 s) reads a task table (`src/core/tasks.ts`) and starts what is due: the PR digest, the review queue, staging test starts, the morning summary, the evening check-in, plus per-Mac upkeep (model proxy scripts, transcript shipping, browser logins, heartbeat, prune). A second launchd job (`fleet.sync`) pulls the repo and reinstalls. Jobs that need an agent start a thread through the `mtalk`/`t3` CLI (`src/core/t3.ts`) |
| Sidebar (`agent-config/sidebar`)                     | A native macOS side window and a hub web page: the owner's PRs by stage, reviews asked of them, a project brief per thread tree, model quota, and a fleet panel. Fed by two more tick tasks on Macs that share a tailnet with the hub                                                                                                                                                                                                                                                                                                                |
| The signals Worker (a personal Cloudflare Worker)    | Runs while every Mac sleeps. Stores each Mac's heartbeat and the latest PR snapshot, alerts when an always-on Mac goes quiet or an awake Mac keeps failing, relays Slack DMs, and answers Telegram commands and an hourly "needs you" list                                                                                                                                                                                                                                                                                                           |

The friction this causes:

- **Changing anything means editing files in another repo.** Moving a job to another Mac is an edit
  to `fleet.json`, a push, and a wait for every Mac to sync.
- **The automation reaches into the app through a seam.** It lists threads through the CLI, reads
  the app's SQLite database read-only for fields the CLI lacks, and for a while minted auth sessions
  to pause app schedules over the WebSocket (`src/core/t3.ts`). With two apps installed it reads
  both and merges the copies. One laptop is alerting now because its evening check-in and project
  briefs still expect the old app's CLI and server to be there (reported by the audit; not
  reproduced here).
- **mTalk's own settings have the same problem at a smaller scale.** An agent can change five
  settings (`apps/server/src/mcp/toolkits/environment/tools.ts:26`); for anything else it either
  hands the owner a list of clicks or hand-edits `settings.json`, which nothing validates.

**Goal:** the owner runs and changes the fleet's one-Mac background jobs, and mTalk's own
configuration, from mTalk on any device: a Fleet screen that shows every Mac's jobs and which Mac
owns each, and a reserved **Your mTalk App** project whose Settings chat can inspect and change
configuration with real tools, schemas and docs.

**Out of scope:** what the jobs themselves decide (PR stage rules, review eligibility, staging
ancestry, GitHub budgets), the skills, the outside watchdog and message relay, and where secrets are
stored. Those stay where they are; see [Boundaries](#boundaries).

### Correction to the audit summary

The audit lists the PR digest, review-queue coordination, staging tests, the morning summary and
the evening check-in under the Worker. In the code they run on the Macs under `fleet.tick`
(`agent-config/src/core/tasks.ts`). The Worker stores what they report and relays messages
(`agent-config/worker/src/core.ts`, `fleet.ts`). The boundary below follows the code.

## Why agent-config left app schedules

The fleet automation used app schedules once (the digest ran as an hourly scheduled task) and moved
off them on purpose. The reasons are recorded in agent-config's ground-up requirements (R1 to R16)
and architecture notes, and in `agent-config/docs/fleet-phase-3a.md`. Any design that moves jobs
back into mTalk has to answer each one.

| #   | Constraint                                                                                                                                             | Evidence                                                                                                | What mTalk's schedules do today                                                                                                                                                        |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| K1  | **Idle costs no tokens.** A cheap deterministic check decides whether there is work; a model starts only when there is                                 | R2: the hourly digest cost one model session an hour to run a script                                    | Every scheduled run is a provider turn: a task must carry a project and a model (`packages/contracts/src/scheduledTask.ts:260-264`). Workflows (Labs) can run code steps with no model |
| K2  | **One named owner per one-Mac job, in a file, movable.**                                                                                               | R1, R5: "digest role = a scheduled task someone made on this Mac"; moving meant rebuilding by hand      | Schedules and workflows live in one machine's local state. Nothing names an owner or moves a task                                                                                      |
| K3  | **Sleep and wake.** A clock job runs once per day, catches up only inside its own window (2 h for the evening check-in), and a skipped day is recorded | `agent-config/src/core/scheduler.ts` (`clockOccurrence`, `clockDeadline`)                               | A fixed-time slot more than 10 minutes late is skipped (`apps/server/src/scheduledTasks/Schedule.ts:78`); workflows' `daily` has the same rule. No per-task window                     |
| K4  | **A start is never doubled.** Intent is written before the thread is started; an unclear start is reconciled, not retried                              | `startRecorded`, `UncertainStart` in `src/core/t3.ts`; the nightly task searches threads by exact title | In-process there is no CLI timeout to be unsure about, but a job runner still needs an idempotent start                                                                                |
| K5  | **Silence is noticed from outside.** Something that runs while every Mac sleeps tells an asleep Mac from an awake, failing one                         | R8; a shell-only "awake" ping is sent before the Bun tick so the two can be told apart                  | Nothing. mTalk has no relay, so it cannot push to a phone when the app is closed (`docs/user/mobile-notifications.md:7`)                                                               |
| K6  | **The fixer does not depend on the thing it fixes.** Sync is shell and git only, copied outside the checkout                                           | architecture §3                                                                                         | Not applicable yet; it becomes a constraint if jobs depend on the mTalk server being up                                                                                                |
| K7  | **Every run leaves a record**, with a log tail for failures                                                                                            | R7                                                                                                      | Scheduled tasks keep the last run only; workflows keep run history                                                                                                                     |
| K8  | **Secrets are per Mac, files 0600, never in argv or a repo**                                                                                           | R10                                                                                                     | The config repo is secret-free by rule; MCP server secrets already use `{ stored }` and `request_secret`                                                                               |
| K9  | **One writer per piece of shared state**                                                                                                               | R11                                                                                                     | The config repo has one file per machine; `usage-host.json` is a single shared file resolved by newest `savedAt`                                                                       |
| K10 | **Works without a shared tailnet**                                                                                                                     | R6: one Mac is invisible on the hub because it is not on the tailnet                                    | mTalk already reaches every Mac over LAN, Tailscale or its own tunnel                                                                                                                  |

## Boundaries

The line: **mTalk owns when, where, who and what happened. agent-config owns what a job does. The
Worker owns noticing from outside. The secret manager owns secrets.**

| Thing                                                                                                     | Moves into mTalk                                                                                        | Stays                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which Mac owns each one-Mac job, its schedule, pause, run now                                             | Yes: job files in the config repo, a runner on the owning Mac, the Fleet screen                         | `fleet.json` loses `singletons`, per-task overrides and `retiredT3Schedules` once each job has moved                                                       |
| The one-Mac jobs' logic: digest, review queue, staging starts, morning summary, quota poll                | No                                                                                                      | agent-config, as `fleet run <task>` commands that an mTalk job calls. Their locks, run records, GitHub budget and tests are reused unchanged               |
| Jobs that are only "start an agent at a time" (the evening check-in)                                      | Yes, natively: mTalk starts the thread itself                                                           | The prompt text can stay a versioned file in agent-config that the job points at                                                                           |
| Per-Mac upkeep that every Mac runs (proxy scripts, transcript shipping, browser logins, heartbeat, prune) | No (see decision D12)                                                                                   | `fleet.tick`. No ownership question, nothing to move with a click                                                                                          |
| `fleet.sync` and the shell "awake" ping                                                                   | No                                                                                                      | agent-config. They must keep working when mTalk or Bun is broken (K6)                                                                                      |
| Silence and failure alerts, Slack DM relay, Telegram commands and hourly list, the stored PR snapshot     | No                                                                                                      | The Worker. mTalk never calls it; agent-config's heartbeat reads mTalk through a documented CLI and reports outward (see [Watchdog](#watchdog-and-alerts)) |
| Secrets (Worker tokens, chat tokens, data keys, model logins)                                             | No                                                                                                      | The secret manager and each Mac's 0600 files. mTalk job files never hold a secret value                                                                    |
| mTalk's own settings, MCP servers, keybindings, jobs                                                      | Yes: the Settings chat, a config service, CLI and tools                                                 | —                                                                                                                                                          |
| Skills, project notes, `CLAUDE.md`, install links                                                         | No                                                                                                      | agent-config                                                                                                                                               |
| Fleet panel, model quota                                                                                  | Yes (quota already shipped as Usage → Limits)                                                           | —                                                                                                                                                          |
| PR view, review queue view, project briefs, the native side window                                        | Later, and mostly through [sub-apps](../sub-apps/README.md) (see [Retiring Sidebar](#retiring-sidebar)) | Sidebar until each has a home                                                                                                                              |

## Upstream Prior Art

Searched `pingdotgg/t3code` PRs, issues and Ideas discussions on 2026-12-07; `upstream/main` was at
`3e9ce2748b` (2026-12-07). The fork's `main` (`5fa1d0d95a`) does not contain 787 of its commits.

| Item                                                              | State                                                | What it is                                                                                                                                                                                                                                                                                                                                                               | Use here                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| t3code#3638                                                       | merged                                               | Scheduled tasks                                                                                                                                                                                                                                                                                                                                                          | The base. In the fork                                                                                                                                                                                                                                                |
| t3code#50365                                                      | open (opened 2026-12-07, size XXL, CI red when read) | **Zero-token gate scripts** on scheduled tasks: a shell gate runs before the turn; exit 0 with empty stdout skips the run; stdout goes into the prompt; a state file persists between ticks (`T3_GATE_STATE_FILE`); saving or running a gated task needs `terminal:operate` and Full access. Bundled with unrelated MCP payload trims across every adapter (14.7k lines) | **Match its contract, do not cherry-pick now.** It solves K1 for prompt tasks but a triggered gate still starts a turn, it adds no owner and no catch-up, and it is too large and unsettled to carry. When it arrives through a sync, prompt jobs get gates for free |
| Discussion #33242 (7 votes), #25056 (6 votes), #50164             | open ideas                                           | Gate command; "run a script, a prompt, or both"; scheduled checks that only wake an agent when something is wrong                                                                                                                                                                                                                                                        | Same need as K1. #25056's script-only mode is what a command job is. Nothing merged                                                                                                                                                                                  |
| Discussion #31997 (4 votes)                                       | open idea                                            | Scheduled tasks as files in a repo, with a CLI to export and apply; cites moving five schedules between machines by hand                                                                                                                                                                                                                                                 | Same need as K2. Job files in the config repo are this, for the fleet                                                                                                                                                                                                |
| t3code#25930                                                      | open                                                 | Opt-in `missedRun: "run_once"`: a fixed-time slot missed while away runs once when back, however late                                                                                                                                                                                                                                                                    | Half of K3. "However late" is what agent-config rejected (an 8 pm check-in must not run at 9 am). Not adopted; the job runner has a window                                                                                                                           |
| t3code#48502, #34815, #49417, #47722                              | merged                                               | Missed and interrupted fixed-time slots are handled and shown as failed; no double fire when the clock steps back                                                                                                                                                                                                                                                        | In the fork after the next sync; the job runner follows the same rules                                                                                                                                                                                               |
| t3code#41513                                                      | closed, not merged                                   | A schedule time zone that survives travel                                                                                                                                                                                                                                                                                                                                | Not available upstream, so a job file names its own time zone                                                                                                                                                                                                        |
| t3code#50959                                                      | open                                                 | A task bound to a thread that moved to another machine turns itself off                                                                                                                                                                                                                                                                                                  | Confirms upstream schedules are bound to one machine                                                                                                                                                                                                                 |
| t3code#43605, #49994                                              | open                                                 | Fallback model chains for automations                                                                                                                                                                                                                                                                                                                                    | Relevant when a job moves to a Mac without the same provider; reuse if merged                                                                                                                                                                                        |
| Workflows (`apps/server/src/workflows`, `docs/user/workflows.md`) | merged, Labs, off by default                         | Durable TypeScript scripts with `every`/`daily` triggers, code steps with no model, `skip`, agent steps, a store, pools, run history on web and mobile, and a CLI                                                                                                                                                                                                        | A real candidate engine; see [Options](#options-considered)                                                                                                                                                                                                          |
| t3code#40222                                                      | open, "DO NOT MERGE", experimental                   | Every feature becomes a builtin plugin (`t3.scheduler` among them), local extensions with hot reload, a plugin SDK, `plugins_*` agent tools, Settings → Plugins. Lists unfixed trust gaps (unapproved server code reloads, mobile activates plugin documents with no approval)                                                                                           | **Watch, do not depend on.** If it lands, fleet jobs and the Settings chat could become an extension instead of fork code. Its trust gaps are the same risk as [approval](#running-code-from-a-synced-file) here                                                     |
| Discussion #47356                                                 | open idea                                            | "Let agents configure more settings": agents can change only 5 settings; one stopped the service and hand-wrote `settings.json`                                                                                                                                                                                                                                          | The exact problem the Settings chat solves. Nothing built upstream                                                                                                                                                                                                   |
| t3code#47948, #45306                                              | merged                                               | MCP servers managed in Settings → Tools; agents add servers without writing keys to `settings.json` (`t3_mcp_server_update`)                                                                                                                                                                                                                                             | **Adopt the pattern** for every config write: validated tool, secrets as references                                                                                                                                                                                  |
| t3code#37952                                                      | open                                                 | Environment-changing tools (`t3_environment_preferences_update`, `t3_theme_set`, `run_scheduled_task_now`) work below Full access, still refused in Supervised and plan mode                                                                                                                                                                                             | Sets the access floor the new config tools follow                                                                                                                                                                                                                    |
| Issue #47230                                                      | open                                                 | A secret pasted in chat ends up in plain text in `settings.json`                                                                                                                                                                                                                                                                                                         | Config tools reject plain secret values                                                                                                                                                                                                                              |
| Issue #41824                                                      | open                                                 | "Restore device defaults" also reset server settings on every connected machine                                                                                                                                                                                                                                                                                          | The blast-radius bug to avoid: a fleet-wide write is always explicit about which machines                                                                                                                                                                            |
| Issue #22362                                                      | open                                                 | Agents replace ordinary waiting with persistent scheduled tasks                                                                                                                                                                                                                                                                                                          | Job tools must say what they are not for; covered by an eval                                                                                                                                                                                                         |
| t3code#26288                                                      | merged                                               | Switch the whole fleet between Stable and Nightly in one step                                                                                                                                                                                                                                                                                                            | Precedent for one fleet-wide setting                                                                                                                                                                                                                                 |
| t3code#17586, #50024                                              | open                                                 | Background services update themselves; `t3 fork` builds and runs your own fork on each machine                                                                                                                                                                                                                                                                           | Touches how a fleet of forks stays current; not needed here                                                                                                                                                                                                          |
| Discussion #50429 "Loops"                                         | open idea                                            | Move scheduled tasks out of Settings into a view with **Needs you / On schedule / Paused** and a calm footer badge                                                                                                                                                                                                                                                       | **Borrow the grouping and the wording** for the Fleet screen                                                                                                                                                                                                         |
| t3code#51000, #48841                                              | open                                                 | Group related threads across projects and machines; Smart cleanup                                                                                                                                                                                                                                                                                                        | Prior art for the Sidebar's Projects view, later                                                                                                                                                                                                                     |
| Discussion #41966, #38571                                         | open ideas                                           | Agent-driven work across machines; fleet-level placement                                                                                                                                                                                                                                                                                                                 | No code                                                                                                                                                                                                                                                              |

Nothing upstream, merged or open, has a reserved project for configuring the app, a named owner
for a task across machines, or a bounded catch-up window.

## Options Considered

### Who runs the one-Mac jobs

| Option                                                                               | What it is                                                                                                                                              | For                                                                                                                                                                                                      | Against                                                                                                                                                                      |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. mTalk is the control plane only**                                               | Jobs keep running under `fleet.tick`. mTalk shows them and writes the owner; the tick reads the owner from a file mTalk keeps                           | Smallest build. The tested scheduler, catch-up and records stay. Jobs run when the mTalk server is down                                                                                                  | mTalk would have to know agent-config's file formats, which does not belong in a public fork. Two processes answer "is it due, did it run". The CLI seam stays for every job |
| **B. mTalk runs the one-Mac jobs; the tick keeps per-Mac upkeep, sync and the ping** | A job is a file in the config repo. The owning Mac's mTalk server runs it: a command (no model) or a prompt (a thread). Commands are `fleet run <task>` | Matches goal 4 as written. One process knows owner, due time, catch-up, pause and history, live on every device. Generic: useful to anyone, nothing private in the fork. `fleet.json` and `t3.ts` shrink | A runner to build. Jobs stop if the mTalk server is not running on the owner (K6). Command jobs still call back into mTalk through its CLI to start threads                  |
| C. Everything moves; the tick is retired                                             | Per-Mac upkeep also becomes mTalk jobs                                                                                                                  | One scheduler                                                                                                                                                                                            | Loses K6 entirely, and moves jobs that have no owner to choose                                                                                                               |

**Recommendation: B**, reached in steps so that A's read-only view ships first and is useful by
itself (decision D1).

### What engine runs a job (inside option B)

| Engine                                                           | K1 no tokens                                                                           | K2 owner | K3 catch-up window                | K7 records    | Cost                                                                                                                                                                                                                                                          |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------- | -------- | --------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scheduled tasks plus t3code#50365 gates                          | Only skips; a triggered run is always a turn, and a task must have a project and model | No       | No (10 minutes)                   | Last run only | Carries a large unmerged upstream change in the most contested upstream file                                                                                                                                                                                  |
| Workflows                                                        | Yes                                                                                    | No       | No (10 minutes, in `triggers.ts`) | Yes           | A five-minute job makes 288 runs a day in the run list; the catch-up change is in an upstream file; Labs flag; failed code steps retry at 5, 20 and 80 minutes, which is wrong for a five-minute tick                                                         |
| **A small fork-only job runner** (`apps/server/src/mtalk/jobs/`) | Yes, by construction                                                                   | Yes      | Yes                               | Yes           | New code (about the size of the usage-host work plus a run store), all in fork-only folders. It starts threads through the same service scheduled tasks use and runs commands through `HostProcess`; it does not replace or wrap scheduled tasks or workflows |

**Recommendation: the small runner** (decision D2). It is the only one that meets K2 and K3 without
editing upstream files. Scheduled tasks and workflows stay exactly as they are, per machine, and the
Fleet screen lists them beside fleet jobs. If upstream merges script-only tasks, file-backed tasks or
bounded missed runs, the runner's job files map onto them and it can be retired.

### What the Settings chat is

| Option                                                      | For                                                                                                                           | Against                                                                                |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| **Reserved project with a generated workspace** (asked for) | A stable place with docs and schemas on disk, its own instructions, its own thread list, and a normal project's tools and CLI | A new reserved kind of project on every machine                                        |
| A No-project thread with injected instructions              | Nothing new on disk                                                                                                           | Nowhere to keep generated docs; each thread starts cold; no project-level instructions |
| The mTalk source checkout as the project                    | Already works for changing mTalk's code                                                                                       | Only on Macs that have the checkout; it is for code, not configuration                 |

The reserved project is what was asked for and is the design below.

## Design: Your mTalk App

### What it is

A reserved project named **Your mTalk App**, present on every environment. The server creates it at
start if it is missing and it cannot be deleted or renamed. Its threads are ordinary threads; the
product calls one a **Settings chat**.

- **Workspace:** `<mTalk home>/app` (normally `~/.mtalk/app`). The server generates its contents at
  start and after an update. It is not a Git repository and is never synced.

  ```text
  ~/.mtalk/app/
    AGENTS.md        generated: this machine, this version, the fleet, the rules below
    docs/            the user guide for the running version, plus the fork's own pages
    schemas/         JSON Schema for server settings, job files, keybindings; the tool list
    NOTES.md         the agent's own notes about the owner's preferences; never regenerated
  ```

- **One per machine.** To change another Mac's settings, start the Settings chat on that Mac with
  the usual Run on picker. This keeps every settings write local to the machine it changes
  (decision D6). Fleet-wide files (jobs, owners) can be changed from any machine's chat.
- **Model and mode:** the machine's default model. The chat needs no special permission mode
  because the tools enforce their own rules (below).

### Tools and CLI

Every change goes through one server service, `MtalkConfigService`, reached three ways: the
Settings UI's existing RPCs, MCP tools, and the `mtalk` CLI. The agent is told to use tools first
and the CLI second, and never to edit `settings.json` or a database by hand.

| MCP tool                                                                                 | CLI                                                                                  | What it does                                                                                                |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `mtalk_config_read`                                                                      | `mtalk settings get [path]`                                                          | Read a scope (server settings, keybindings, MCP servers, fleet profile, jobs). Secrets show as `{ stored }` |
| `mtalk_config_schema`                                                                    | `mtalk settings schema`                                                              | The JSON Schema and one-line description for a scope or a path                                              |
| `mtalk_config_update`                                                                    | `mtalk settings set`, `mtalk settings validate`                                      | Apply a validated patch. Returns before and after, and a change id                                          |
| `mtalk_config_changes`                                                                   | `mtalk settings changes`, `mtalk settings revert <id>`                               | List recent changes; undo one                                                                               |
| `mtalk_docs_search`                                                                      | `mtalk docs [query]`                                                                 | Search the bundled guide                                                                                    |
| `mtalk_jobs_list`, `mtalk_job_save`, `mtalk_job_move`, `mtalk_job_run`, `mtalk_job_runs` | `mtalk job list\|show\|save\|move\|pause\|resume\|run\|runs\|approve\|status --json` | Fleet jobs (next section)                                                                                   |

Existing tools keep working and are not duplicated: `schedule_task` and its siblings,
`t3_mcp_server_update`, `t3_theme_set`, `t3_environment_read`, `t3_project_*`,
`mtalk_fleet_repos`.

- **Context cost.** New tools are loaded in full only in the reserved project's threads. Elsewhere
  they are deferred behind the existing tool search, so ordinary threads pay a few names, not the
  schemas (decision D8). `agentContextBudget.json` is updated and the evals run.
- **Schemas come from the code.** `schemas/` is generated from the Effect schemas in
  `packages/contracts`, so it cannot drift from what the server accepts.
- **Device-only settings** (appearance, font sizes and the rest of `ClientSettingsSchema`) live on
  each device, not the server. The chat can explain them and link to the page; it cannot change
  them in the first version.

### Safety

A server-side rule per change, enforced in `MtalkConfigService` whatever the thread's permission
mode, since some providers pre-approve mTalk's own tools.

| Tier                                                                  | Examples                                                                                                                                                              | Rule                                                                                                                                       |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| **1. Reversible preferences**                                         | New-thread defaults, background activity, writing style, worktree cleanup, sidebar behaviour                                                                          | Applied at once. Recorded with before and after. One-click **Undo** in the chat and in Settings → Recent changes                           |
| **2. Runs code, spends tokens unattended, or reaches other machines** | Saving or moving a fleet job, MCP servers, provider binary paths and launch arguments, project scripts, anything written to the config repo, turning on Labs features | The tool returns a pending change; the owner sees the diff in a confirm card and approves it. Then it is recorded and undoable like tier 1 |
| **3. Can lock the owner out or destroy data**                         | Removing a tunnel, revoking sessions or pairings, signing out of the fleet profile, auth and managed-policy settings, deleting projects or threads, uninstalling      | Not available to the chat. It says where the control is and why it will not do it                                                          |

- **Access floor:** the caller must be a live thread above Supervised and outside plan mode, the
  same floor upstream is moving environment tools to (t3code#37952). Linked callers from another
  machine may read; they may write only fleet-wide files, never this machine's own settings.
- **Secrets:** a plain value in a secret field is refused with a pointer to `request_secret`.
  Reads never return a secret.
- **Untrusted input:** the chat can read the web like any thread. Tier 2's confirm card and tier
  1's undo are the defence; tier 3 is simply absent.
- **The change journal** lives in a fork-only SQLite file beside the fleet index, never in
  `statev2.sqlite`. Thirty days are kept.

### Entry points

- **Web and desktop:** an **Ask mTalk** button in the Settings header; "Your mTalk App" in the
  command palette; a **Recent changes** section under Settings → General with Undo. The project is
  left out of the sidebar's project list until it has an open thread (decision D7).
- **Mobile** shows **Ask mTalk** at the top of Settings for each machine that can start a thread.
  **Recent changes** appears at the bottom, including for read-only machines. Search by machine
  name to see its actions together.
- **Keybinding:** none in the first version.

## Design: fleet jobs

### What a job is

One file per job in the config repo, `jobs/<name>.json`, beside `usage-host.json`:

```json
{
  "version": 1,
  "name": "evening-check-in",
  "title": "Evening check-in",
  "enabled": true,
  "owner": { "environmentId": "…", "label": "Laptop B", "savedAt": "2026-12-07T19:00:00Z" },
  "schedule": {
    "type": "clock",
    "time": "20:00",
    "timeZone": "America/Los_Angeles",
    "catchUpMinutes": 120
  },
  "run": {
    "kind": "prompt",
    "repository": "github.com/<org>/<repo>",
    "promptFile": "~/…/evening-check-in.md",
    "model": { "…": "…" },
    "workspace": "new_worktree"
  }
}
```

```json
{
  "name": "pr-digest",
  "schedule": { "type": "interval", "everySeconds": 300 },
  "run": { "kind": "command", "command": ["fleet", "run", "digest"], "timeoutSeconds": 900 }
}
```

- **Two kinds.** `command` runs a program with no model (K1). `prompt` starts a thread. A prompt
  job may later take a gate with the same contract as t3code#50365.
- **A prompt names a repository, not a path.** The owning Mac resolves it against its own projects.
  If the repository is not a project there, the job does not run and says so; the Move dialog
  offers the [project parity](../project-parity/README.md) "Add" action. This is the failure that
  stopped one Mac's review queue for three days.
- **A prompt can be a file on the Mac** (`promptFile`) so the text stays versioned where it is
  today, or inline.
- **No secret values.** A command gets its secrets the way it does now.

### Owner, and moving a job

- **One owner, named in the file (K2, K9).** Only that Mac runs the job. There is no automatic
  failover (decision D3): an owner that is asleep is shown as asleep, with what will happen when it
  wakes and a **Move to this Mac** action.
- **A move is immediate when both Macs are reachable.** The device making the change tells the old
  and the new owner directly, then the config repo records it, as the usage host does today. Macs
  that were not reachable learn it at their next sync (every 5 minutes,
  `FleetProfileService.ts:61`). To avoid a double run in that gap, a new owner that could not
  confirm the old one has stopped waits two sync intervals before its first run.
- **Before a move, the target is checked** and the dialog says what is missing: the repository is
  not a project there, the provider or model is not set up there, the command is not on its PATH,
  the job is not approved there.
- **Pause and resume** are a field in the file; **Run now** is a call to the owner.

### Schedule, sleep and wake (K3, K4)

- `interval`: runs when the interval has passed since the last start.
- `clock`: once per local day in the job's own time zone. Due from the occurrence until the end of
  its catch-up window. After that the day is recorded as **Skipped (owner was asleep)**, shown in
  the run list, and counted as a miss for alerts. Daylight-saving rules follow
  `agent-config/src/core/scheduler.ts`, whose tests are ported.
- The runner checks once a minute from an in-memory table; it holds no long timers, so a wake is
  noticed within a minute and an idle server does no work.
- **Starting a thread is idempotent.** The run row is written first with a key made from the job
  name and the occurrence; the thread is launched with that key as its command id; a restart
  finds either the thread or nothing and never starts a second.
- **A prompt run follows its thread.** It is running until the thread goes quiet, succeeded if it
  ends without a pending question, and "needs you" if it asks one. The next occurrence does not
  start while the previous is unresolved; that is shown, not silent.
- **Commands** get `MTALK_JOB_NAME` and `MTALK_JOB_OCCURRENCE_DAY`, a timeout, and bounded output.
  One run of a job at a time.

### Run records (K7)

Each run keeps start, end, exit or thread, a status (`succeeded`, `failed`, `skipped`, `needs you`,
`running`) and the last 16 KiB of output. Kept 30 days in the fork-only SQLite file on the owner.
A device reads them from the owner when it is connected and shows its cached copy when it is not.

### Running code from a synced file

A job file that says "run this command on that Mac" is remote code execution by design, the same
risk the sub-apps doc names. Each Mac keeps an approval per job, keyed by a hash of what would run
(kind, command or prompt, prompt file path, workspace and mode).

- A change made through a session on the owner with the right permissions is approved there in the
  same action, so the usual case is one click.
- A change that arrives by sync for a job this Mac owns pauses the job as **Changed elsewhere:
  review and approve**, with the diff (decision D4).
- Saving, approving or running a command job needs `terminal:operate` as well as
  `orchestration:operate`, matching upstream's rule for gate scripts.

### Watchdog and alerts

mTalk cannot notice its own silence and cannot reach a phone whose app is closed (K5). So:

- **Inside mTalk:** the Fleet screen's **Needs you** group and a footer badge show failing jobs,
  skipped days, pending approvals and asleep owners. A connected device shows these live.
- **Outside:** `mtalk job status --json` prints every job this Mac owns with its last runs. The
  agent-config heartbeat already reports task health to the Worker every five minutes; it adds
  these rows and a check that the mTalk server is up. The Worker's existing rules then alert on a
  failing job, a silent always-on Mac, and an awake Mac whose mTalk is down, through Slack and
  Telegram as today (decision D11).
- mTalk makes no outbound call to the Worker, so the zero-telemetry invariant is untouched and the
  feature works for someone with no Worker.

### Contracts and services

All new code is in fork-only folders.

| Package                                                           | Change                                                                                                                                                                                                 |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/contracts/src/mtalk/jobs.ts`, `appConfig.ts` (new)      | Job file, run, approval; config read, patch, change. RPCs and one change stream. Server config gains a capability flag so clients can say "update mTalk on that Mac"                                   |
| `packages/contracts/src/clientRpcPermissions.ts` (upstream file)  | Scopes for the new mutations                                                                                                                                                                           |
| `apps/server/src/mtalk/jobs/` (new)                               | Job files (through the config repo sync), owner resolution, schedule, runner, run store, approval, MCP toolkit, CLI                                                                                    |
| `apps/server/src/mtalk/app/` (new)                                | Reserved project, workspace generator, `MtalkConfigService`, change journal, MCP toolkit, CLI                                                                                                          |
| `apps/server/src/mtalk/remote/FleetProfileService.ts`             | Sync `jobs/*.json` beside `usage-host.json`                                                                                                                                                            |
| `packages/client-runtime/src/mtalk/`                              | Atoms and commands through `createEnvironmentRpcCommand`; a pure function that joins every connected machine's jobs, schedules and workflows into the Fleet screen's rows                              |
| `apps/web/src/mtalk/fleet/`, `apps/mobile/src/mtalk/fleet/` (new) | The Fleet screen                                                                                                                                                                                       |
| Upstream files touched                                            | Sidebar footer entry, settings header button, command palette group, mobile Settings and Connections rows, project list filter for the reserved project. Each gets a line in `mtalk/FORK-CHANGELOG.md` |

**Performance.** The runner is one in-memory check a minute. The Fleet screen adds no polling: it
subscribes to a change stream per connected machine while open and reads cached rows otherwise.
Run output is capped and paged. Nothing animates continuously.

## Design: the Fleet screen

A destination of its own, **Fleet**, in the sidebar footer beside Usage on web and desktop, and a
row in Connections on mobile (decision D9). It does not replace Settings → Environments, which
keeps pairing, tunnels and the map; Fleet links to it.

### Desktop sketch

```
Fleet                                                              [ Ask mTalk ]

Needs you (2)
  ⚠ Evening check-in     Laptop B · asleep since 18:40      Catch-up ends 22:00   [ Move to this Mac ]
  ⚠ Review queue         Always-on Mac · changed elsewhere                        [ Review and approve ]

Machines
  This Mac        connected · build 5fa1d0d · load fine        owns 2 jobs
  Always-on Mac   connected · build 5fa1d0d · memory elevated  owns 1 job    usage host
  Laptop B        not reachable from this device · last seen 18:40           [ Environments ]

Fleet jobs                                                          [ + New job ]
  Name               Owner            Schedule             Last run             Next
  PR digest          This Mac ▾       every 5 min          ✓ 2 min ago          in 3 min     ⋯
  Staging starts     This Mac ▾       every 5 min          ✓ 2 min ago          in 3 min     ⋯
  Review queue       Always-on Mac ▾  every 5 min          paused (approve)     —            ⋯
  Evening check-in   Laptop B ▾       20:00, catch-up 2 h  ✓ yesterday 20:01    today 20:00  ⋯
  Morning summary    This Mac ▾       08:00, catch-up 2 h  skipped today        tomorrow     ⋯

On this Mac only                                   (scheduled tasks and workflows, as today)
  ▸ This Mac (3 scheduled tasks, 1 workflow)
  ▸ Always-on Mac (1 scheduled task)
```

A job opens in place: its file as a form, the owner picker with the pre-move checks, Pause, Run now,
and its runs (status, time, output tail or a link to the thread). The `⋯` menu holds Edit, Pause,
Run now, Delete. "On this Mac only" rows link to the existing Scheduled tasks and Workflows pages
for that machine; they are not editable here.

### Phone sketch

```
‹ Connections          Fleet
Needs you
  Evening check-in · Laptop B asleep          ›
Fleet jobs
  PR digest            This Mac   ✓ 2 min     ›
  Review queue         Always-on  paused      ›
  Evening check-in     Laptop B   20:00       ›
Machines
  This Mac ✓   Always-on ✓   Laptop B —
```

```
‹ Fleet                Evening check-in
Owner      Laptop B · asleep since 18:40     [ Move ]
Schedule   20:00 Pacific · catch-up 2 h
[ Pause ]  [ Run now ]
Runs
  Yesterday 20:01   ✓  thread ›
  Sat 20:00         skipped (owner was asleep)
```

Every change from a phone is a call to a reachable Mac, which writes the config repo; with no Mac
reachable the screen is read-only from cache and says so.

### Retiring Sidebar

| Sidebar piece                                                               | Where it goes                                                                                                                                | When                  |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| Model quota bars                                                            | Usage → Limits                                                                                                                               | Shipped               |
| Fleet panel (hub page)                                                      | The Fleet screen. Fixes the Mac the hub cannot see (K10)                                                                                     | Phase 2               |
| Hub heartbeat for fleet health (`hub-heartbeat` task on tailnet Macs)       | Not needed once the fleet panel is gone and the Worker heartbeat carries job status                                                          | Phase 4               |
| PR view (stages, "for you", paste list) and the review queue view           | A sub-app fed by the existing `fleet snapshot` output, if the sub-apps direction is approved; otherwise a later native screen (decision D13) | Later, own workstream |
| Projects view (thread trees and briefs)                                     | A later workstream on thread grouping; upstream t3code#51000 is the prior art                                                                | Later, own workstream |
| The native side window (attach to an app, pin, hotkey, Stage Manager strip) | Kept as a thin shell until the three views above have homes, then decided (decision D14)                                                     | Later                 |
| Hub server, spokes' brief delivery, Tailscale and Access gates              | Deleted last, when nothing reads them                                                                                                        | After the rows above  |

This workstream replaces the fleet panel and removes the need for the hub heartbeat. It does not
design the PR, review or project views.

## What users will hit

"When" is the phase that delivers the row. "Who chose": the owner asked, the agent chose, or it
already existed. Decisions carry their number from [Open decisions](#open-decisions); every other
row follows from a decision, existing code or a standard.

### Outcome 1: a Settings chat that can change mTalk

| #   | Action or case                                                           | What happens                                                                                                                    | When      | Who chose       | Type        | Why                                                                     |
| --- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- | --------- | --------------- | ----------- | ----------------------------------------------------------------------- |
| A1  | Open Settings → Ask mTalk, the palette entry, or the mobile Settings row | A new thread in Your mTalk App on this machine                                                                                  | P1        | owner asked     | consequence | The ask                                                                 |
| A2  | "Turn on X" for a tier 1 setting                                         | Applied, shown as before → after, with Undo                                                                                     | P1        | agent chose     | decision D5 | Reversible settings should not need a click each                        |
| A3  | "Add this MCP server", "change the Claude binary path"                   | A confirm card with the diff; applied on approve                                                                                | P1        | agent chose     | decision D5 | These run code                                                          |
| A4  | "Remove the tunnel", "sign me out", "delete that project"                | Refused, with where the control is                                                                                              | never     | agent chose     | decision D5 | A remote chat must not be able to lock the owner out                    |
| A5  | Paste a token into the chat for a setting                                | Refused; the chat opens a secret request instead                                                                                | P1        | already existed | consequence | Issue #47230                                                            |
| A6  | Ask what a setting does or where it is                                   | Answered from the bundled guide and schema for the running version                                                              | P1        | owner asked     | consequence | Self-describing docs                                                    |
| A7  | Change another Mac's settings                                            | Start the chat on that Mac with Run on                                                                                          | P1        | agent chose     | decision D6 | Keeps each write local to its machine                                   |
| A8  | Change a device-only setting (theme on this phone, font size)            | Explained and linked, not changed                                                                                               | later     | agent chose     | consequence | Those settings are not on the server                                    |
| A9  | Undo a change later                                                      | Settings → Recent changes → Undo, or ask the chat                                                                               | P1        | agent chose     | consequence | Every way in needs a way out                                            |
| A10 | Use the config tools from an ordinary thread                             | Found through tool search; same rules                                                                                           | P1        | agent chose     | decision D8 | Capabilities should be reachable by any agent, without the context cost |
| A11 | The thread is in Supervised or plan mode                                 | Reads work; writes are refused with the reason                                                                                  | P1        | already existed | consequence | Upstream's access floor                                                 |
| A12 | Delete or rename Your mTalk App                                          | Not offered                                                                                                                     | never     | agent chose     | consequence | Reserved                                                                |
| A13 | The agent hand-edits `settings.json` anyway                              | Nothing stops a shell; the instructions and the evals steer it to the tools, and the server validates the file as it does today | no change | already existed | consequence | Not worth a sandbox                                                     |

### Outcome 2: see the fleet

| #   | Action or case                            | What happens                                                               | When | Who chose       | Type        | Why                                            |
| --- | ----------------------------------------- | -------------------------------------------------------------------------- | ---- | --------------- | ----------- | ---------------------------------------------- |
| F1  | Open Fleet                                | Machines, fleet jobs, and each machine's own scheduled tasks and workflows | P2   | owner asked     | decision D9 | Goal 4                                         |
| F2  | A Mac is not reachable from this device   | Shown with its cached rows and "last seen"; no actions                     | P2   | agent chose     | consequence | The device cannot tell asleep from unreachable |
| F3  | A Mac runs an older mTalk                 | "Update mTalk on that Mac"; its jobs are not listed                        | P2   | agent chose     | consequence | Capability flag                                |
| F4  | A fleet Mac this device never paired with | Named in a note with a link to Environments                                | P2   | already existed | consequence | Same rule as project parity                    |
| F5  | Jobs still under `fleet.tick`             | Not shown                                                                  | P2   | agent chose     | consequence | mTalk does not read agent-config's files       |
| F6  | Something needs the owner                 | A "Needs you" group and a footer badge; nothing else in the sidebar moves  | P2   | agent chose     | consequence | Upstream "Loops" idea                          |

### Outcome 3: own, move and run jobs

| #   | Action or case                                     | What happens                                                                  | When  | Who chose       | Type            | Why                                     |
| --- | -------------------------------------------------- | ----------------------------------------------------------------------------- | ----- | --------------- | --------------- | --------------------------------------- |
| J1  | Create a prompt job                                | Saved to the config repo, approved on the owner, runs on schedule             | P3    | owner asked     | decision D1     | Goal 4                                  |
| J2  | Create a command job                               | Same, with no model involved                                                  | P4    | owner asked     | decision D1, D2 | K1                                      |
| J3  | Move a job, both Macs reachable                    | Checks the target, switches at once                                           | P3    | agent chose     | consequence     | Usage host precedent                    |
| J4  | Move a job, old owner unreachable                  | New owner waits two sync intervals, then runs                                 | P3    | agent chose     | consequence     | Avoids a double run                     |
| J5  | Owner asleep at a clock time                       | Runs on wake inside the catch-up window, else that day is recorded as skipped | P3    | already existed | consequence     | K3, today's behaviour                   |
| J6  | Owner asleep for days                              | No failover; shown under Needs you with Move                                  | P3    | agent chose     | decision D3     | Wrong-Mac runs are worse than late runs |
| J7  | The repository is not a project on the owner       | The job does not run and says so; Move offers Add                             | P3    | agent chose     | consequence     | The three-day queue failure             |
| J8  | The provider or model is missing on the owner      | Same: does not run, says why                                                  | P3    | agent chose     | consequence     | Providers are per machine               |
| J9  | A job file changes by sync on its owner            | Paused as "changed elsewhere" until approved                                  | P3    | agent chose     | decision D4     | Synced files that run code              |
| J10 | Last night's thread is still waiting on a question | Tonight's run does not start; shown under Needs you                           | P3    | already existed | consequence     | Today's behaviour                       |
| J11 | Pause, resume, run now, delete                     | From any device through a reachable Mac                                       | P3    | owner asked     | consequence     | Reverse states                          |
| J12 | The mTalk server is not running on the owner       | Jobs do not run; the outside heartbeat reports it                             | P4    | agent chose     | decision D11    | K5, K6                                  |
| J13 | An agent uses a fleet job to wait for something    | Told not to in the tool text; covered by an eval                              | P3    | agent chose     | consequence     | Issue #22362                            |
| J14 | A job that runs on every Mac                       | Not a fleet job                                                               | never | agent chose     | decision D12    | No owner to choose                      |

### Outcome 4: agent-config hands over, the Worker keeps watch

| #   | Action or case                                                    | What happens                                                                                 | When      | Who chose       | Type         | Why                                      |
| --- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | --------- | --------------- | ------------ | ---------------------------------------- |
| C1  | The laptop alert about the old app's CLI                          | Fixed in agent-config now, independent of this work                                          | P0        | agent chose     | consequence  | It is broken today                       |
| C2  | The evening check-in                                              | First job to move; agent-config's nightly task and its schedule-retirement code go           | P3        | agent chose     | decision D10 | Prompt-only, and the one that is failing |
| C3  | Digest, staging starts, review queue, morning summary, quota poll | Become command jobs one at a time, each with the other Macs held on the old commit for a day | P4        | agent chose     | consequence  | agent-config's own cutover rule          |
| C4  | A job fails three times, or a clock job once                      | Slack and Telegram alert from the Worker, as today                                           | P4        | already existed | consequence  | Unchanged path                           |
| C5  | Telegram commands, hourly list, Slack DMs                         | Unchanged                                                                                    | no change | already existed | consequence  | Stay in the Worker                       |
| C6  | Sync and the awake ping                                           | Unchanged                                                                                    | no change | already existed | consequence  | K6                                       |

### Outcome 5: Sidebar

| #   | Action or case               | What happens      | When  | Who chose   | Type         | Why                                               |
| --- | ---------------------------- | ----------------- | ----- | ----------- | ------------ | ------------------------------------------------- |
| S1  | Fleet panel on the hub page  | Replaced by Fleet | P2    | owner asked | consequence  | Goal 4                                            |
| S2  | PR, review and project views | Stay in Sidebar   | later | agent chose | decision D13 | Each needs its own design                         |
| S3  | The native side window       | Stays             | later | agent chose | decision D14 | Nothing in mTalk replaces an always-visible strip |

## Phased rollout

Each phase is at most two PRs, is useful without the next, and gets its own short spec and sign-off
before it is built. Phases 1 and 2 do not depend on decisions D1 to D4.

| Phase                      | Delivers                                                                                                                                                                                                    | PRs                                    | Local proof                                                                                                                                                                                                                                    |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **0** (agent-config)       | The laptop stops alerting: setup checks and briefs follow the app that is installed                                                                                                                         | 1, in agent-config                     | Its own tests                                                                                                                                                                                                                                  |
| **1. Your mTalk App**      | Reserved project, generated workspace, `MtalkConfigService` with tiers, journal and undo, `mtalk settings` and `mtalk docs`, the MCP tools; then entry points and Recent changes on web, desktop and mobile | 2 (server, then clients)               | Isolated dev state; the Replay provider for the flow, one cheap real model for tool use; tests for every tier and for undo; `evals/mcp-tool-use` cases that fail before (uses the tool, not the file; refuses tier 3; refuses a pasted secret) |
| **2. Fleet, read-only**    | The Fleet destination: machines, each machine's scheduled tasks and workflows, Needs you                                                                                                                    | 2 (web and desktop, then mobile)       | Two dev servers on one Mac standing in for two machines; screenshots of every state                                                                                                                                                            |
| **3. Fleet jobs: prompt**  | Job files, owner, runner with catch-up, run store, approval, `mtalk job`, tools; list, move, pause, run now and runs on all clients. The evening check-in moves                                             | 2 (contracts and server, then clients) | agent-config's clock and daylight-saving tests ported with a fake clock; move with and without the old owner reachable; restart mid-start; the Replay provider                                                                                 |
| **4. Fleet jobs: command** | The command kind, `mtalk job status --json`; agent-config's heartbeat reads it; the one-Mac tasks cut over one at a time                                                                                    | 1 in mTalk, 1 in agent-config          | Timeout, output cap, overlap, permission tests; one job run for a day on one Mac with the others held                                                                                                                                          |
| **5. Sidebar**             | Hub heartbeat and fleet panel removed; the other views as their own workstreams                                                                                                                             | Per workstream                         | —                                                                                                                                                                                                                                              |

**Left to real machines** (cannot be shown on one Mac): a real lid-closed sleep across a clock time;
config repo sync between real Macs across a move; the Worker alert path end to end.

### Hit every surface

| Surface          | Applies | Note                                                                                                                                                                                           |
| ---------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entry points     | Yes     | Settings header, command palette, sidebar footer, mobile Settings and Connections. No keybinding in the first version                                                                          |
| Clients          | Yes     | Web, desktop (same pages), mobile. Shared logic in `packages/client-runtime/src/mtalk`                                                                                                         |
| Providers        | Yes     | The chat works with any provider that takes MCP tools; one without tool search gets the tools loaded in the reserved project only. A prompt job names its provider and is checked on the owner |
| Agents           | Yes     | Every capability is a service method behind an MCP tool and a CLI command                                                                                                                      |
| Contracts        | Yes     | `packages/contracts/src/mtalk/`; one upstream file for scopes                                                                                                                                  |
| Reverse states   | Yes     | Undo and Recent changes; pause and resume; move and move back; approve and un-approve by editing; delete a job. Tier 3 is deliberately one-way closed                                          |
| Connection modes | Yes     | LAN, Tailscale, tunnel; a device with no reachable Mac is read-only from cache                                                                                                                 |
| Languages        | Yes     | All new copy in the web and mobile catalogs                                                                                                                                                    |
| Docs             | Yes     | A user page for the Settings chat and for fleet jobs, kept in this folder so upstream's `docs/user` stays conflict-free, and bundled into the workspace                                        |
| Evals            | Yes     | New tool descriptions and the generated `AGENTS.md` are model-facing text                                                                                                                      |

## Open decisions

Each is the owner's to make. The first option is the recommendation.

| #       | Decision                           | Recommend                                                                                      | Alternative, and what changes                                                                                                                               |
| ------- | ---------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **D1**  | Who runs the one-Mac jobs          | mTalk, with job files in the config repo; `fleet.tick` keeps per-Mac upkeep, sync and the ping | mTalk only shows and assigns; `fleet.tick` keeps running everything. Much less to build, but mTalk must read agent-config's formats and the app seam stays  |
| **D2**  | Engine                             | A small fork-only job runner                                                                   | Workflows as the engine: less new code, but a catch-up change in an upstream file, 288 runs a day per five-minute job, and a Labs flag turned on fleet-wide |
| **D3**  | Owner is asleep or gone            | No automatic failover; show it and offer Move                                                  | Fail over to the next eligible Mac after a delay. Fewer missed runs, but double runs and jobs landing on a Mac without the right access                     |
| **D4**  | A job changes by sync              | The owning Mac pauses it until approved                                                        | Trust the config repo. No friction, but anyone who can write the repo runs code on a Mac                                                                    |
| **D5**  | What the chat may change by itself | Three tiers: reversible at once with undo, code-running with a confirm, lock-out never         | Confirm everything (safer, slower), or apply everything a Full access thread asks for (faster, relies on undo)                                              |
| **D6**  | Other machines' settings           | Open the chat on that machine                                                                  | One chat changes any linked machine. Convenient, but one mistake reaches the whole fleet and it needs links between every pair                              |
| **D7**  | Where the project shows            | Settings, palette and mobile Settings; in the sidebar only while it has an open thread         | Always pinned in the sidebar                                                                                                                                |
| **D8**  | Config tools in ordinary threads   | Reachable through tool search                                                                  | Only in the reserved project                                                                                                                                |
| **D9**  | Where Fleet lives                  | Its own destination beside Usage; a Connections row on mobile                                  | A Settings page next to Environments (no new footer entry, but jobs sit three clicks deep)                                                                  |
| **D10** | First job to move                  | The evening check-in                                                                           | The PR digest. Bigger payoff, but it needs the command kind first and is the job everything else reads                                                      |
| **D11** | How the outside learns about jobs  | agent-config's heartbeat reads `mtalk job status --json`; mTalk calls nothing                  | An optional outbound heartbeat URL in mTalk. Works without agent-config, but it is a network call the fork's invariants would have to allow                 |
| **D12** | Per-Mac upkeep tasks               | Stay on `fleet.tick`                                                                           | Move them too, later, and retire the tick. One scheduler, but nothing can fix a Mac whose mTalk is down                                                     |
| **D13** | PR and review views                | A sub-app fed by `fleet snapshot`, decided in the sub-apps workstream                          | Native mTalk screens                                                                                                                                        |
| **D14** | The native side window             | Keep it until the PR, review and project views have homes, then decide                         | Retire it when Fleet ships, or build a compact mTalk window                                                                                                 |
| **D15** | What to sign off now               | The direction and Phase 1 only; each later phase returns with its own spec                     | Sign off Phases 1 to 4 together                                                                                                                             |

## Found along the way

- One laptop is alerting because two agent-config tasks expect the old app (row C1). It is a fix in
  agent-config and should not wait for this work.
- `fleet.json` still carries `retiredT3Schedules` and `t3.ts` the code to pause and delete old app
  schedules. Both can go when the old app is off every Mac.
- The fork does not contain 787 commits of `upstream/main`. Phase 3 builds on missed-slot fixes
  that arrive with the next sync.
- One nightly job is already switched off in `fleet.json` and is not migrated.

## Not verified

- Nothing was run and no screen was prototyped; the sketches are text. The code-architect skill
  asks for a prototype with screenshots and a council read before sign-off; neither was done here
  (this pass was told to write the design only and start no other agents).
- The cause of the laptop alert was taken from the audit, not reproduced.
- Whether the mTalk server runs as a background service on every Mac, or only while the desktop app
  is open. Option B needs it running on each owner.
- Whether a thread launch accepts a caller-chosen command id that makes a repeat launch a no-op.
  The idempotent start depends on it; otherwise the run store needs its own guard.
- Whether the user guide is in the server bundle today. If not, Phase 1 adds it.
- How a reserved, non-Git project appears in project lists and grouping on web and mobile, and what
  it takes to hide it from the sidebar.
- Where exactly a Fleet entry fits in the web sidebar's footer; the Usage page exists (`/usage`) but
  the footer's layout was not read.
- Whether a device can tell the old and new owner directly in one action when they are not linked
  to each other, as the usage host change does.
- Whether the config repo sync can carry a folder of job files at its current 5-minute cadence
  without hitting GitHub limits; job files change rarely, so this is expected to be fine.
- Which settings are tier 1, 2 or 3 was sorted by reading the schema's top level, not every field;
  the Phase 1 spec needs the full list.
- Whether every Mac's launchd job can run `mtalk job status --json` under macOS privacy rules.
- Upstream discussions were searched by keyword; one using other words could have been missed.
  t3code#50365's diff was too large for the API and was read from its branch.
