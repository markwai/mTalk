# Project parity: which machine has which project

Status: **design only, 2026-12-07. Nothing is built and nothing here is signed off.** Open decisions
for the owner are listed under [Open decisions](#open-decisions).

## Problem & Goal

Projects drift between machines. A repository is an mTalk project on one Mac and not on another, and
nothing shows that until work fails there. m1's peer-review queue failed for three days partly
because three repositories were not mTalk projects on m1.

**Goal:** from any device, the owner sees every project on every machine in one view, sees at once
where a project is missing, and can add it to that machine from the same view when that is possible.
When it is not possible, the view says why and what to do.

**Unchanged:** adding a project the current way works everywhere as it does today. Nothing is added,
synced or removed unless the owner asks.

## Upstream Prior Art

Searched `pingdotgg/t3code` PRs, issues and Ideas discussions, and `upstream/main` (last commit
2026-12-05), on 2026-12-07.

| Item                                                                                | State              | What it is                                                                                                                                             | Use here                                      |
| ----------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| t3code#22180                                                                        | merged             | "Add to another machine" in the web Run on menu: clone onto a connected machine, choose SSH or HTTPS and the folder, copy ignored files such as `.env` | **Adopt.** This is the clone flow             |
| t3code#11762, #40739, #33439, #47239, #48074                                        | merged             | Tracked background clone with progress, cancel, retry; re-clone after failure; HTTPS to SSH fallback on GitHub                                         | Adopt (already in the fork)                   |
| t3code#11323                                                                        | merged             | Project pickers mark projects that live on another machine                                                                                             | Same grouping rule reused                     |
| t3code#41109                                                                        | open               | Mobile: add the current project to another machine from the new-task picker                                                                            | Reuse its sheet if it merges before PR 3      |
| t3code#45266 (issue #45265, discussion #40861)                                      | open               | Browse the target machine's folders in the dialog                                                                                                      | Comes for free when merged                    |
| t3code#39704 (issue #39655)                                                         | open               | Clone URL for forges on plain HTTP or a custom port                                                                                                    | Comes for free when merged                    |
| t3code#49159                                                                        | open               | Clearer error when an HTTPS clone has no credentials                                                                                                   | Comes for free when merged                    |
| t3code#23531                                                                        | closed, not merged | Explicit grouping of non-Git copies across machines                                                                                                    | Not adopted; non-Git folders stay per machine |
| Discussion #38571 "Add actual clustering", #16173 "Per-project default environment" | open ideas         | Fleet-level project placement                                                                                                                          | No code to adopt                              |

Nothing upstream, merged or open, shows projects against machines in one view, and nothing clones
for an agent on a named machine with progress. We build the view and reuse upstream's clone.

## What the code does today

There are two separate systems that know "which machine has which repository". They use different
identities and different clone code.

### 1. Clients already hold every machine's project list (upstream)

- Each client keeps a project list per saved machine, live while connected and from a local cache
  while not (`packages/client-runtime/src/state/shell.ts:237`,
  `packages/client-runtime/src/state/projectEntities.ts:93-116`).
- Each project carries a `repositoryIdentity` resolved on its own machine
  (`packages/contracts/src/environment.ts:267-283`). Its key is `host/owner/repo`, lowercased
  (`packages/shared/src/git.ts:212`). When a checkout has both `upstream` and `origin` remotes the
  grouping key is `origin`'s (`apps/server/src/project/RepositoryIdentityResolver.ts:140-152`,
  `:217-226`), so a fork and its parent are different repositories.
- `buildProjectGroups` groups projects across machines by that key
  (`packages/client-runtime/src/state/projectGrouping.ts:402`). The sidebar and Run on use it.
- Web "Add to another machine": `openAddProjectToMachine`
  (`apps/web/src/components/AddProjectToMachineDialog.tsx:79`), targets from `useAddProjectTargets`
  (`apps/web/src/hooks/useAddProjectTargets.ts:16-41`: connected, has the source-control write
  permission, project has a remote URL). Default folder is the target's "Add project" base directory
  plus the repository folder name (`AddProjectToMachineDialog.tsx:130-136`). The clone runs on the
  target through `projectCloneStart` (`apps/web/src/lib/addProjectToMachine.ts:144-158`).
- The server tracks that clone in `ProjectCloneTracker`
  (`apps/server/src/project/ProjectCloneTracker.ts:284`): the project is registered first, progress
  is streamed (`packages/contracts/src/projectClone.ts:25-41`), cancel and retry exist, threads
  cannot start on a half-cloned tree (`ProjectCloneTracker.ts:489`). The record is in memory only
  (`:101`).
- Mobile can already clone onto a chosen machine from a given remote URL: `useHandoffProject` pushes
  `AddProjectDestination` (`apps/mobile/src/features/threads/useHandoffProject.tsx:66-78`), and the
  composer shows `ProjectCloneBanner`. It has no ignored-file copy.

### 2. The fleet repo catalog (fork)

- Each server indexes its own projects and, as a mirror, pulls every linked peer's list once a
  minute (`apps/server/src/mtalk/fleet/FleetService.ts:251-351`, `:630-643`). `listRepos` returns
  the catalog with `presentOn` (`FleetService.ts:415`,
  `packages/contracts/src/mtalk/fleet.ts:124-150`).
- UI: a list in Settings → Environments with "Clone here", which only ever targets the Mac the
  window belongs to (`apps/web/src/mtalk/FleetSettingsPanel.tsx:203-234`, `:435-473`), and a command
  palette group (`apps/web/src/mtalk/useFleetPaletteGroups.tsx`).
- Agents: `mtalk_fleet_repos` and `mtalk_fleet_ensure_repo`
  (`apps/server/src/mtalk/fleet/FleetMcpToolkit.ts:60-88`).

Problems found in the catalog, each of which would make a parity view wrong:

| #   | Problem                                                                                                                                                                                  | Where                                                                                                                                                                               |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | Presence is only ever added. A project removed from a machine stays "present" forever                                                                                                    | `FleetIndexDb.ts:509-541`; the only `DELETE`s are for search items (`:363`, `:926-933`)                                                                                             |
| C2  | One presence row per repository per machine, so a second checkout overwrites the first                                                                                                   | `FleetIndexDb.ts:207-214`                                                                                                                                                           |
| C3  | The key is `owner/repo` with the host dropped, so the same path on two hosts is one entry                                                                                                | `FleetIndexDb.ts:39-69`                                                                                                                                                             |
| C4  | Folders without a Git remote are not indexed at all                                                                                                                                      | `FleetIndexer.ts:185-197`                                                                                                                                                           |
| C5  | `ensureRepo` runs a bare `git clone` with a 3-minute limit: no progress, no cancel or retry, no HTTPS/SSH fallback, no guard against threads starting mid-clone                          | `FleetService.ts:566-584`                                                                                                                                                           |
| C6  | `mtalk_fleet_ensure_repo` on another machine is refused when the link between the two is paired below full access, although `t3_project_create` and `t3_project_clone` are allowed there | `FleetMcpToolkit.ts:129`, `apps/server/src/mcp/McpToolAccess.ts:360-391`, `apps/server/src/mcp/linkOrigin.ts:57-63`, `apps/server/src/mcp/toolkits/project/handlers.ts:735`, `:780` |
| C7  | The default folder differs from the Add project flow: fleet `defaultCloneRoot` (`~/Documents`) against the machine's "Add project" base directory                                        | `FleetService.ts:163-186`, `FleetIndexDb.ts:28`                                                                                                                                     |
| C8  | A machine only knows peers it is linked to and only when its role is `mirror`                                                                                                            | `FleetService.ts:253-265`                                                                                                                                                           |

## Options Considered

| Option                                     | Where the table's data comes from                                             | For                                                                                                                                                                                         | Against                                                                                                                                   |
| ------------------------------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **A. Client join**                         | The project lists every client already holds, grouped by `repositoryIdentity` | No new server call or polling. Live. Same identity as the sidebar and Run on. Works the same on web, desktop and mobile. Shows non-Git folders. Offline machines keep their last-known list | Only machines saved on this device. Does nothing for agents                                                                               |
| **B. Server catalog**                      | `listRepos` on one Mac                                                        | One call. Covers Macs this device never paired with. Serves agents                                                                                                                          | Wrong today (C1 to C4). Up to a minute stale. Depends on that one Mac being reachable, on peer links between Macs, and on its mirror role |
| **C. A for the view, B fixed for agents**  | View: A. Agents: the catalog, repaired, with both using the same key          | Each side uses the source that is accurate for it. The view ships without server work                                                                                                       | Two code paths to keep agreeing; held together by one shared key function and tests                                                       |
| D. New fleet-wide table in the config repo | A file per machine listing its projects                                       | Works with no machine online                                                                                                                                                                | New sync surface and a third source of truth; iOS cannot write the repo                                                                   |

**Recommendation: C.** Build the view on A first (it answers the owner's ask and needs no server
change), then repair the catalog so an agent or scheduled task can check and fix parity, which is
what would have prevented the m1 failure.

## Decision (proposed)

### What counts as the same project

- **Key:** the repository grouping key that clients already use: `host/owner/repo` of `origin` when
  the checkout has a separate `upstream`, otherwise of the checkout's main remote. The view always
  groups by repository; it ignores the sidebar's per-project "keep separate" setting.
- **Same repository, different paths:** one row. The path is shown per machine and is never an
  error.
- **Forks:** a fork and its parent are two rows (mTalk and T3 Code are two rows).
- **Several checkouts of one repository on one machine** (a second clone, a project rooted in a
  subfolder, a worktree registered as a project): one cell with a count; the row's detail lists each
  path.
- **mTalk-made worktrees for threads** are not projects and do not appear.
- **Folders with no Git remote:** one row per machine and path, in a collapsed section at the
  bottom, marked "can't be cloned". They are never matched across machines by name.
- **No project (scratch) folders** are left out.
- **Archived projects** count as present and are dimmed.
- **Server catalog (PR 4):** keeps `owner/repo` for github.com so existing entries and `repos.json`
  imports keep working, and uses `host/owner/repo` for every other host. One shared function maps a
  client key to a catalog key.

### Where the view lives

- **Web and desktop:** a new Settings page, **Fleet projects**, next to Environments. A table needs
  the width, and the Environments page already holds the fleet map, the remote panel and fleet
  settings. Also reachable from the command palette ("Fleet projects") and from a link on the
  existing Fleet Repo Catalog card. That card stays as it is in v1.
- **Phone, iPad, Android:** a "Fleet projects" row in Connections (where the fleet section already
  is, `apps/mobile/src/features/connection/ConnectionsRouteScreen.tsx:82`) opening a list of
  projects, each with its machines; a project opens a detail screen with one row per machine. No
  table on mobile in v1.
- **Columns** are the machines saved and enabled on the device, this Mac first, then by name. Fleet
  Macs that are not paired with the device are named in a note under the table with a link to
  Environments; they are not columns in v1.

### Desktop sketch

```
Settings › Fleet projects

Projects on every machine                      [ Missing somewhere ▾ ]  [ Search…        ]
3 machines · 14 projects · 4 missing on at least one machine

                          This Mac         m1                Mac mini
                          connected        connected         offline · last seen 2h ago
                                                             [ Connect ]
──────────────────────────────────────────────────────────────────────────────────────────
▸ markwai/mTalk           ✓                ✓                 ✓ last known
▸ HammingHQ/hamming       ✓                [ + Add ]         ✓ last known
▸ HammingHQ/agent-config  ✓                Cloning 42%  ✕    ?
▸ HammingHQ/infra         ✓                Failed  [Retry]   ✗ last known
▸ pingdotgg/t3code        ✓ 2 checkouts    ✓                 ✗ last known
──────────────────────────────────────────────────────────────────────────────────────────
▸ Folders with no Git remote (2) · can't be cloned

1 fleet Mac is not paired with this device: studio. Pair it in Environments.
```

A row opens in place:

```
▾ HammingHQ/hamming       github.com/hamminghq/hamming
    This Mac     ~/Documents/hamming                   Open · Project settings
    m1           Not on this machine                   [ Add to m1… ]
    Mac mini     ~/code/hamming · last known           Offline
```

Hovering a cell shows the same line as its detail row. The default filter is "Missing somewhere";
"All" shows every row. Column headers are sticky; the first column is sticky when the table scrolls
sideways. Clone progress is a number that updates, not a spinning icon.

### Phone sketch

```
‹ Connections        Fleet projects
[ Missing somewhere ]  [ All ]

HammingHQ/hamming                                ›
  ✓ This Mac   ✓ Mac mini   ✗ m1

HammingHQ/agent-config                           ›
  ✓ This Mac   m1 cloning 42%   ? Mac mini

markwai/mTalk                                    ›
  On all 3 machines
```

```
‹ Fleet projects     HammingHQ/hamming
github.com/hamminghq/hamming

This Mac     ✓  ~/Documents/hamming
Mac mini     ✓  ~/code/hamming
                Offline · last known
m1           ✗  Not on this machine
                [ Add to m1 ]
```

### States

Every state says what it is on hover (web) or in the detail row (all clients).

| State                      | Cell shows                                                                 | When                                                                           | Way out                                                                                                               |
| -------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| Present                    | ✓                                                                          | A project for this repository is registered there and the machine is connected | Open it, or its project settings, from the detail row                                                                 |
| Present, several checkouts | ✓ and a count                                                              | More than one project there shares the repository                              | Detail lists each path                                                                                                |
| Present, archived          | dim ✓ "archived"                                                           | Every project there for it is archived                                         | Unarchive in project settings                                                                                         |
| Path differs               | ✓, with the path printed under it for the whole row                        | Folder name differs between machines                                           | None needed; informational                                                                                            |
| Missing, can add           | "+ Add"                                                                    | Machine connected, the row has a remote URL, this device may clone there       | Click: clone flow below                                                                                               |
| Missing, no remote         | ✗ "no Git remote"                                                          | The folder has no remote anywhere                                              | Publish it from the machine that has it (existing Publish repository), or add the folder by hand on the other machine |
| Missing, not allowed       | ✗ "this device can't add projects on m1"                                   | The device's pairing lacks the source-control or project permission there      | Change the device's access on that machine (Settings → Access)                                                        |
| Missing, machine too old   | ✗ "update mTalk on m1"                                                     | Its server has no tracked clone                                                | Update that machine                                                                                                   |
| Cloning                    | "Cloning 42%" and the stage; "No progress for a while" when Git goes quiet | A tracked clone is running there                                               | ✕ cancels and removes the partial folder                                                                              |
| Copying files              | "Copying files…" (web and desktop)                                         | Clone done, ignored files being written                                        | Finishes by itself; failures list the files                                                                           |
| Clone failed or cancelled  | "Failed" with Git's message in the detail                                  | The tracked clone ended without finishing                                      | Retry, or Remove (deletes the empty project there)                                                                    |
| Offline, last known        | dim ✓ or ✗ "last known"                                                    | Machine saved on this device but not connected; the cached list is shown       | "Connect" in the column header; no Add while offline                                                                  |
| Unknown                    | ?                                                                          | Saved machine whose list this device has never loaded, or is still loading     | Connect; resolves by itself once the list arrives                                                                     |
| Not paired                 | named in the note, no column                                               | Fleet Mac this device has no saved connection to                               | Pair it in Environments                                                                                               |

Two edge cases:

- **Mac restarted after a failed clone.** The clone record is in memory, so after a restart the
  target has a project with an empty folder and no repository identity. It shows as a "no Git
  remote" folder on that machine and the repository row still says Missing. Adding again into the
  same folder reuses that project (t3code#33439), so the normal action repairs it.
- **Clone in progress has no identity yet.** The new project gets its identity when the clone ends
  (`apps/server/src/ws.ts:3324`). Until then the cell is matched to its row through the clone
  record's remote URL and the project id the view started; that project is kept out of the "no Git
  remote" section while its clone record exists.

### Clone flow

1. The owner clicks "+ Add" in a missing cell (web/desktop) or "Add to m1" (mobile).
2. **Web and desktop:** the existing "Add to another machine" dialog opens with the target set. The
   source is the row's project on a connected machine, this Mac first. It shows the remote URL, SSH
   or HTTPS, the folder on the target (default: the target's Add project base directory plus the
   repository folder name; editable), and the ignored files to copy with `.env*` ticked. If no
   machine that has the project is connected, the dialog still clones; the file list is not offered.
   **Mobile:** the existing clone destination screen opens for that machine with the URL filled in.
   No file copy on mobile.
3. The target machine registers the project and clones with its own Git credentials. Nothing secret
   leaves the source machine; the URL is sent with any login stripped.
4. The view stays open (one small option added to the dialog; today it jumps to the new project).
   The cell shows progress from the target's clone stream, then ✓. The usual clone toast and the
   composer banner on that project keep working.
5. **Failure.** The cell turns to Failed with Git's own message. Common causes and what the detail
   row says:
   - _No credentials on the target_ (private repository, no SSH key or credential helper there): the
     message from Git, plus "sign in under Settings → Source control on m1, or use SSH, then Retry".
     A GitHub HTTPS failure is already retried over SSH once (t3code#47239).
   - _Folder exists and is not empty:_ pick another folder (Retry reopens the dialog).
   - _Machine went offline mid-clone:_ the cell falls back to Offline; on reconnect it shows what the
     machine reports.
6. **Undo.** A finished clone is an ordinary project; remove it in project settings on that machine.
   The matrix has no Remove for finished projects in v1.

### Agents and scheduled tasks

The same capability stays reachable without the UI, through the existing tools:

- `mtalk_fleet_repos` gains the list of machines the answering Mac knows (label, reachable, last
  synced), so "missing on m1" can be read from one call. Requires PR 4 to be right.
- `mtalk_fleet_ensure_repo` (with `environmentId` for another machine) starts the same tracked clone
  the UI uses, so it has progress, the mid-clone thread guard, cancel and retry, and waits for the
  result by default. It is allowed for linked callers the way `t3_project_create` is, because it
  only adds.
- The clone-start steps that live inline in the WebSocket handler (`apps/server/src/ws.ts:3302-3339`)
  move into one server function used by the handler and by `ensureRepo`.
- A scheduled task can then run "list repositories missing on any machine and tell me", or a queue's
  preflight can call `mtalk_fleet_ensure_repo` before it starts. Neither is built in v1; both become
  possible.
- Tool descriptions change in PR 5, so the `evals/` cases for these tools run before it merges.

## Contracts and services touched

| PR  | Package                                                                                                      | Change                                                                                                                                                                          |
| --- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `packages/client-runtime/src/mtalk/projectParity.ts` (new)                                                   | Pure function: projects, machines and clone records in; rows, columns and cell states out. Unit-tested. No wire change                                                          |
| 1   | `apps/web/src/mtalk/projects/` (new), settings route and nav entry, command palette entry                    | The table, read-only                                                                                                                                                            |
| 2   | `apps/web/src/components/AddProjectToMachineDialog.tsx` (upstream file)                                      | One option: stay on the current page after the clone starts                                                                                                                     |
| 2   | `apps/web/src/mtalk/projects/`                                                                               | Add, progress, cancel, retry, reasons                                                                                                                                           |
| 3   | `apps/mobile/src/mtalk/projects/` (new), one row in Connections, one stack route                             | List and detail; Add pushes the existing `AddProjectDestination` route                                                                                                          |
| 4   | `apps/server/src/mtalk/fleet/FleetIndexDb.ts`, `FleetIndexer.ts`                                             | Replace a machine's presence on every sync (C1); key presence by project (C2); host in the key for non-GitHub hosts (C3)                                                        |
| 4   | `packages/contracts/src/mtalk/fleet.ts`                                                                      | `FleetListReposResult.machines` (optional); `presentOn` may list a machine more than once                                                                                       |
| 5   | `apps/server/src/project/` (upstream folder), `apps/server/src/ws.ts`                                        | Clone start as one function                                                                                                                                                     |
| 5   | `apps/server/src/mtalk/fleet/FleetService.ts`, `FleetMcpToolkit.ts`, `packages/contracts/src/mtalk/fleet.ts` | `ensureRepo` uses the tracked clone; optional `wait`; result status gains `cloning` (only returned when `wait` is false, so older clients never see it); linked callers allowed |

Upstream-owned files that change get an entry in `mtalk/FORK-CHANGELOG.md`. All user-facing copy goes
through the web and mobile translation catalogs.

**Performance.** The view adds no request and no timer: it is derived from project lists and clone
streams the app already subscribes to (web subscribes to every machine's clone stream today,
`apps/web/src/components/ProjectCloneToastCoordinator.tsx:37`). Mobile subscribes per machine only
while the screen is open. The derivation is one pass over a few hundred projects at most; the table
is under a few hundred rows and is not virtualized. Server side, PR 4 adds one delete per peer sync;
the peer feed's repository list is already sent whole each minute (about 200 bytes per repository).

**Surfaces checked.** Entry points: Settings page, command palette, link from the catalog card; no
keybinding. Clients: web, desktop (same page), mobile. Providers: none involved. Agents: the two
fleet tools. Reverse states: cancel, retry, remove a failed clone, remove a project in its settings.
Connection modes: any saved machine, over LAN, Tailscale or tunnel, since the client talks to each
machine directly. Languages: new copy on web and mobile. Docs: this file and the workstream table.

## PR plan

Small PRs, in order. 1 to 3 are client-only. 4 and 5 are server-only and can run alongside.

1. **Table, read-only (web and desktop).** Shared parity model with tests, the Settings page, the
   palette entry. Proof: two dev servers on this Mac standing in for two machines, screenshots of
   every state that needs no clone.
2. **Add from the table (web and desktop).** Dialog option, cell clone states, reasons. Proof: clone
   a public and a private repository between the two dev servers; a failure with no credentials; a
   cancel; a retry.
3. **Mobile list and detail, with Add.** Proof: simulator paired to both dev servers.
4. **Catalog is correct.** C1 to C3, machines in `mtalk_fleet_repos`. Proof: tests in
   `Fleet.test.ts` for remove, second checkout, non-GitHub host.
5. **`ensure_repo` uses the tracked clone.** Proof: tests, the evals, and one real call from a thread
   on one dev server to the other.

After PR 4, the web catalog card and the palette group read correct data with no change of their own.

## Out of scope for v1

- Removing a project from a machine from this view.
- Any automatic parity: "keep these on every machine", clone on first use, nightly repair.
- Syncing project settings, scripts, icons or pins between machines.
- Whether checkouts are on the same branch or commit.
- "Add all missing to m1" in one action (see D7).
- Copying folders that have no Git remote.
- Columns for fleet Macs not paired with this device.
- Rows for catalog entries that are on no machine (see D2).
- A table layout on iPad.

## Open decisions

Each is the owner's to make. First option is the recommendation.

| #   | Decision                                        | Recommend                                                                                                                          | Alternative                                                                                                                                                    |
| --- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Where the view lives on web/desktop             | Its own Settings page, "Fleet projects"                                                                                            | A section inside Settings → Environments, under the fleet panel (no new nav entry, but a narrow, long page)                                                    |
| D2  | Which rows exist                                | Projects that are on at least one machine                                                                                          | Also repositories listed in the fleet catalog (`repos.json`) that are on no machine, as rows that are missing everywhere. Needs one server call and PR 4 first |
| D3  | Phone                                           | Can add a project to a machine (reuses the existing clone screen; no ignored-file copy)                                            | Read-only on the phone                                                                                                                                         |
| D4  | After Add                                       | Stay on the table and watch the cell                                                                                               | Jump to the new project, as Run on does today                                                                                                                  |
| D5  | Different paths on different machines           | Shown, never flagged                                                                                                               | Flag rows whose folder differs from the fleet catalog's expected folder                                                                                        |
| D6  | Agents working through a limited link           | May add a repository on that machine, like `t3_project_create`                                                                     | Stay refused; only full-access links can                                                                                                                       |
| D7  | Bulk add                                        | Later: a column action "Add N missing…" with a confirm list                                                                        | In v1                                                                                                                                                          |
| D8  | Offline machine                                 | Show its last-known cells, dimmed                                                                                                  | Show ? for every cell until it reconnects                                                                                                                      |
| D9  | Default folder for agent clones (`ensure_repo`) | Keep the catalog and per-machine overrides, then fall back to the machine's Add project base directory, so the UI and agents agree | Keep the separate fleet `defaultCloneRoot` (`~/Documents`)                                                                                                     |

## Not verified

- Nothing was run. Every claim about behavior comes from reading the code on `main` at `3d3077d5a2`.
- Whether the cached project list for an offline machine carries a time, for "last seen 2h ago". If
  not, the header says "offline" only.
- Whether a client can turn a clone record's remote URL into exactly the key the server computes,
  for every forge (GitLab and Bitbucket SSH aliases have special cases server-side). The view also
  matches by the project id it started, which covers clones started from the view.
- Whether clients know each machine's home folder, needed to compare paths as `~/…`. The sketch
  assumes they do; otherwise only folder names are compared.
- How an archived project appears in the client's project list; the "archived" state assumes the
  list still includes it.
- C6 was read from the access rules, not reproduced. With a full-access link the call is forwarded
  today.
- Whether the mobile clone destination screen behaves well when opened from Connections rather than
  from a thread or a prompt link.
- Whether Mark's machines are all linked to each other and set to `mirror`; PR 4 and 5 only help
  agents on Macs that are.
- Upstream discussions were searched by keyword through the API; a discussion using other words
  could have been missed.
