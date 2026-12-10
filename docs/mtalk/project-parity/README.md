# Project parity: which machine has which project

Status: **approved and built 2026-12-08.** The owner chose the existing Settings → Projects page
and its phone screen as the basis, swapping machine columns past three, and the recommended option
for every decision under [Decisions](#decisions).

## Problem & Goal

Projects drift between machines. A repository is an mTalk project on one Mac and not on another, and
nothing shows that until work fails there. m1's peer-review queue failed for three days partly
because three repositories were not mTalk projects on m1.

**Goal:** from any device, the owner opens the Projects page they already use and sees, for every
project, which machines have it and which do not, and can add it to a machine that lacks it from
there when that is possible. When it is not possible, the page says why and what to do.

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
identities and different clone code. A third part, the Settings → Projects page, is where the
proposal lands.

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

### 3. Settings → Projects today

**Web and desktop** (`apps/web/src/components/settings/ProjectsSettings.tsx`). With no project
picked the page is: the Import card (`:43-59`), the scope sentence "Applying settings for … across …"
(`SettingsScopeSentence.tsx:82`, mounted by `settingsLayout.tsx:664`), the Actions card, and a
project chooser (`ProjectsSettings.tsx:72-74`).

- The chooser is a list of project **groups**, already joined across machines
  (`useSettingsProjectGroups.ts`). Each row is icon, name, one path, chevron
  (`SettingsScopeNotice.tsx:89-104`, `:128-165`).
- A row names its machines only when two rows share a name (`SettingsScopeNotice.tsx:94-99`). That
  is why only the "No project" rows show a machine today. Nothing says a project is missing
  somewhere.
- Picking a machine in the scope sentence hides every project that machine lacks
  (`settingsScopeAxis.ts:75-85`), which is the opposite of what parity needs.
- A picked project's page ends with a Checkouts section: one row per machine that has it, with its
  path, grouping rule and Remove (`ProjectSettingsPanel.tsx:465-538`). Machines without the project
  are not mentioned.

**Phone, iPad, Android** (`apps/mobile/src/features/settings/SettingsProjectOverviewRouteScreen.tsx`).
Seen live on an iPhone Duo (folded) on 2026-12-08:

- Settings → Code → Projects shows the title and one grey sentence, "Choose a project with the
  filter above to manage its name, checkouts and removal." (`:100-104`). There is no list.
- The only list of projects is inside the toolbar's filter menu
  (`components/SettingsEnvironmentFilterHeader.tsx:9-79`): names only, with no path, machine or icon.
- The filter knows connected machines only (`settings-environment-filter.tsx:33-43`), so an offline
  machine's checkouts are not shown anywhere in mobile Settings.
- A picked project's page has: icon, name and "N checkouts" (`:327-350`), Project (name), Organize
  (pin, archive), Checkouts (`:407`), Repositories, Danger.
- This checkout has no `apps/mobile-nitro`; `apps/mobile` is the only mobile client here.

## Options Considered

### Where the data comes from

| Option                                     | Source                                                                        | For                                                                                                                                                                                         | Against                                                                                                                                   |
| ------------------------------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **A. Client join**                         | The project lists every client already holds, grouped by `repositoryIdentity` | No new server call or polling. Live. Same identity as the sidebar and Run on. Works the same on web, desktop and mobile. Shows non-Git folders. Offline machines keep their last-known list | Only machines saved on this device. Does nothing for agents                                                                               |
| **B. Server catalog**                      | `listRepos` on one Mac                                                        | One call. Covers Macs this device never paired with. Serves agents                                                                                                                          | Wrong today (C1 to C4). Up to a minute stale. Depends on that one Mac being reachable, on peer links between Macs, and on its mirror role |
| **C. A for the view, B fixed for agents**  | View: A. Agents: the catalog, repaired, with both using the same key          | Each side uses the source that is accurate for it. The view ships without server work                                                                                                       | Two code paths to keep agreeing; held together by one shared key function and tests                                                       |
| D. New fleet-wide table in the config repo | A file per machine listing its projects                                       | Works with no machine online                                                                                                                                                                | New sync surface and a third source of truth; iOS cannot write the repo                                                                   |

**Recommendation: C**, unchanged from round 1.

### Where the view lives

| Option                                        | For                                                                                                                                                                                                                                                                                                  | Against                                                                                                               |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| **1. Extend Settings → Projects** (chosen)    | The list of projects already exists there and is already joined across machines; parity is two more facts per row. The project page already has a per-machine Checkouts section, which is where "add it here" belongs. On the phone the same screen is empty today, so the list is a gain on its own | The settings scope bar and the list have to agree (see D10). Two upstream-owned files get a small hook each           |
| 2. A separate "Fleet projects" page (round 1) | A full-width table; no upstream file touched                                                                                                                                                                                                                                                         | A second list of the same projects next to the first. The owner asked for the existing page as the basis (2026-12-08) |
| 3. A section in Settings → Environments       | Sits with the other fleet panels                                                                                                                                                                                                                                                                     | That page is already long, and projects are not what it is about                                                      |

**Why the separate page lost.** It duplicated a list the app already shows, and its table needed
none of the page's width once the cells were only a check or a button. Everything it showed fits in
the rows and the Checkouts section that are already there.

## Decision

### What counts as the same project

- **Rows are today's rows.** The list keeps the groups Settings → Projects already shows, so the
  sidebar's grouping setting still decides what a row is.
- **Presence is by repository**, whatever the grouping: a machine "has" a row's project when any
  project on it shares the row's repository key (`host/owner/repo` of `origin` when the checkout has
  a separate `upstream`, otherwise of its main remote). A checkout kept separate therefore does not
  make its repository look missing on the machine it lives on.
- **Same repository, different paths:** present. The row keeps showing one path as today; each
  machine's own path is in the cell's tooltip and in Checkouts. Never an error.
- **Forks:** a fork and its parent are different repositories, so two rows.
- **Several checkouts on one machine:** present, with a count; Checkouts lists each path as today.
- **A project rooted in a subfolder** (grouping by repository path): if the other machine has the
  repository but no project at that subfolder, the cell says "Repository is there" and offers no
  clone; the folder is added there with Add project.
- **Folders with no Git remote:** present where they are, "No Git remote" everywhere else. Never
  matched across machines by name.
- **No project (scratch) folders:** listed as today, with no parity. They are per machine by design.
- **Archived projects** count as present.
- **Server catalog (PR 5):** keeps `owner/repo` for github.com so existing entries and `repos.json`
  imports keep working, and uses `host/owner/repo` for every other host. One shared function maps a
  client key to a catalog key.

### Desktop: Settings → Projects, nothing picked

Mockup: [`mockups/proposed-desktop.html`](mockups/proposed-desktop.html) (first artboard, 1400×900).

```
Settings / Projects                                                  Ask mTalk   ✕
────────────────────────────────────────────────────────────────────────────────────
 Import projects and their threads                                        [ Open ]
────────────────────────────────────────────────────────────────────────────────────
 Applying settings for [All projects ▾] across [All environments ▾]

 Actions
 ┌ Actions …                                                       [ + Add action ] ┐
 └ No actions configured.                                                           ┘

 Choose a project to manage its name, icon, checkouts and actions.
                                                [ All 6 | Missing on a machine 4 ]
 ┌──────────────────────────────────────────────────────────────────────────────────┐
 │ Project                           MacBook Pro          m1                         │
 │ ailg                              ✓                    [ + Add ]                › │
 │ ~/Documents/ailg                                                                  │
 │ gtm                               ✓                    Cloning 42% ▬▬  ✕        › │
 │ markwai/agent-config              ✓                    ✓                        › │
 │ markwai/mTalk                     ✓                    ✓                        › │
 │ mint                              ✓                    ⊘ No Git remote          › │
 │ mWhisper                          ✓                    [ + Add ]                › │
 │ No project   MacBook Pro · ~/.t3/scratch                                        › │
 │ No project   m1 · ~/.mtalk/scratch                                              › │
 └──────────────────────────────────────────────────────────────────────────────────┘
```

- **Columns** are the machines saved and enabled on this device, this Mac first, then by name. At
  most three are shown. With more machines, a "Machines" menu in the header row swaps which three
  are shown: picking another machine replaces a column. The table never scrolls sideways and never
  squeezes its cells. Each device remembers its own choice. A project's Checkouts section always
  lists every machine, so a hidden machine is one click away. (Owner's call, 2026-12-08.)
- **Filter.** "All" is the default, because the page's first job is still choosing a project.
  "Missing on a machine" keeps only rows with at least one missing cell.
- **Clicking a row** still opens the project. Only the Add button, Cancel and Retry act on a cell.
- **An environment picked in the scope sentence.** The list shows that machine's projects as today,
  then a second group, "Not on m1", listing what the other machines have and it
  lacks, each with Add. This is the answer to "what is m1 missing" (see D10).
- **Offline machine.** Its column header says "offline"; its cells show the last known state,
  dimmed, with no Add.
- **Fleet Macs not paired with this device** are named in one line under the list, with a link to
  Environments. They get no column.

### Desktop: a project's page

Second artboard of the same file. Only Checkouts changes. It lists every machine, not only the ones
that have the project:

```
 Checkouts
 ┌ Grouping rule decides how each checkout joins project groups in the sidebar. … ┐
 │ MacBook Pro                                    [ Default (Group by repository) ▾ ] │
 │ ~/Documents/ailg                                                                   │
 │ m1                                                     [ + Add to this machine… ]  │
 │ Not on this machine                                                                │
 └────────────────────────────────────────────────────────────────────────────────────┘
```

A missing machine's row carries the same states as a cell: Add, cloning with Cancel, failed with
Retry, or the reason it cannot be added.

### Phone: Settings → Code → Projects

Mockup: [`mockups/proposed-phone.html`](mockups/proposed-phone.html). It draws the folded Duo layout of the live capture
at 466 wide, and an ordinary phone layout below that width.

The phone gets a real list where it has a sentence today. Each row is one project with one line
that says where it stands, so nothing has to be read across columns:

```
 Projects                                         ‹   ≡

 Choose a project to manage its name, checkouts
 and removal.

 [ All 6 | Missing on a machine 4 ]

 ┌──────────────────────────────────────────────┐
 │ 👾 ailg                              [ Add ] │
 │    ● Not on m1                               │
 │ GM gtm                                     › │
 │    Cloning 42% · m1                    ▬▬    │
 │ AC markwai/agent-config                    › │
 │    ✓ On both machines                        │
 │ m  markwai/mTalk                           › │
 │    ✓ On both machines                        │
 │ 💰 mint                                    › │
 │    ⊘ No Git remote · can't be cloned         │
 │ 🎙 mWhisper                          [ Add ] │
 │    ● Not on m1                               │
 └──────────────────────────────────────────────┘
 No project
 ┌ MacBook Pro  ~/.t3/scratch                     › ┐
```

- **Tapping a row** picks that project, exactly as the filter menu does today. The filter menu
  stays.
- **The line under the name** is "On both machines" / "On all 3 machines", or names the machines
  that lack it ("Not on m1", "Not on 2 of 3 machines"), or shows the clone in progress, or the
  reason it cannot be added.
- **Add** on the row appears when exactly one machine lacks the project and it can be added. With
  more than one, the row opens the project and Checkouts has an Add per machine.
- **Offline machines** are included from the cached list ("Not on m1 · offline, last known"), which
  mobile Settings does not do today.
- **More than three machines.** The same swap as on desktop. The line under each name and the "Missing
  on a machine" filter judge only the three shown machines. A "Machines" row above the list swaps
  which three those are. The project's page still lists every machine.
- **iPad** uses the same screen in the Settings split view.

### Phone: a project's page

```
 ‹ All projects
 👾 ailg
    1 checkout · not on 1 machine

 Project      [ Name: ailg ]
 Organize     Pin · Archive project
 Checkouts
 ┌ MacBook Pro                                    ┐
 │ ~/Documents/ailg                               │
 │ m1                                             │
 │ Not on this machine                            │
 │ [ + Add to this machine ]                      │
 └────────────────────────────────────────────────┘
   Adding clones the repository there with that machine's own Git sign-in.
 Repositories …
 Danger …
```

- **"All projects"** is new and is the way back to the list. Today the only way back is the filter
  menu; Back leaves the page.
- **Checkouts** lists every machine, as on desktop.

### Region-by-region changes

For an overlay of today's screens. `changed`: the proposal alters it. `new`: inserted between
existing regions. Desktop ids 1 to 6 follow the screenshot's top-to-bottom order.

| id            | Screen               | Region today                                                                            | Kind                                                             | Today                                                                                              | Proposed                                                                                                                                                          | Owner file                                                                                                          |
| ------------- | -------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `desk-1`      | Desktop Projects     | Header "Settings / Projects" with Ask mTalk                                             | untouched                                                        | The breadcrumb, Ask mTalk and Close.                                                               | The same.                                                                                                                                                         | `apps/web/src/routes/_chat.settings.tsx`                                                                            |
| `desk-2`      | Desktop Projects     | "Import projects and their threads" card                                                | untouched                                                        | Opens the import page for one machine.                                                             | The same.                                                                                                                                                         | `apps/web/src/components/settings/ProjectsSettings.tsx`                                                             |
| `desk-3`      | Desktop Projects     | Scope bar "Applying settings for … across …"                                            | untouched                                                        | Two menus choose the project and the machine the page applies to.                                  | It looks the same; picking a machine now also adds a "Not on that machine" group under the list (`desk-new-b`).                                                   | `apps/web/src/components/settings/SettingsScopeSentence.tsx`                                                        |
| `desk-4`      | Desktop Projects     | Actions card                                                                            | untouched                                                        | Lists the actions shared by all projects.                                                          | The same.                                                                                                                                                         | `apps/web/src/components/settings/ProjectActionsSettings.tsx`                                                       |
| `desk-5`      | Desktop Projects     | "Choose a project to manage its name, icon, checkouts and actions."                     | changed                                                          | One sentence above the project list.                                                               | The same sentence, with an "All / Missing on a machine" filter and its counts at the right end of the line.                                                       | `apps/web/src/components/settings/SettingsScopeNotice.tsx`                                                          |
| `desk-new-a`  | Desktop Projects     | (none)                                                                                  | new, after `desk-5`                                              | Nothing: the list has no header.                                                                   | A header row at the top of the list card that names each machine as a column.                                                                                     | `apps/web/src/mtalk/projects/` (new)                                                                                |
| `desk-6a`     | Desktop Projects     | Project rows (ailg … mWhisper)                                                          | changed                                                          | Each row shows an icon, the name, one path and a chevron, and does not say which machines have it. | Each row keeps all of that and adds one cell per machine: a check, an Add button, clone progress with Cancel, Failed with Retry, or the reason it can't be added. | `apps/web/src/components/settings/SettingsScopeNotice.tsx`                                                          |
| `desk-6b`     | Desktop Projects     | "No project" rows                                                                       | untouched                                                        | One row per machine's scratch folder, labelled with the machine and path.                          | The same, with empty machine cells.                                                                                                                               | `apps/web/src/components/settings/SettingsScopeNotice.tsx`                                                          |
| `desk-new-b`  | Desktop Projects     | (none)                                                                                  | new, after `desk-6b`, only while a machine is picked in `desk-3` | Projects the picked machine lacks are hidden.                                                      | A second group, "Not on <machine>", lists them with an Add button each.                                                                                           | `apps/web/src/mtalk/projects/` (new)                                                                                |
| `desk-new-c`  | Desktop Projects     | (none)                                                                                  | new, after the list, only when it applies                        | Nothing says a fleet Mac is not paired with this device.                                           | One line names those Macs and links to Environments.                                                                                                              | `apps/web/src/mtalk/projects/` (new)                                                                                |
| `desk-d1`     | Desktop project page | Checkouts section                                                                       | changed                                                          | One row per machine that has the project, with its path, grouping rule and Remove.                 | The same rows, plus one row for each machine that lacks it, saying "Not on this machine" with "Add to this machine…".                                             | `apps/web/src/components/settings/ProjectSettingsPanel.tsx`                                                         |
| `desk-d2`     | Desktop project page | Every other section (Project, defaults, Actions, Repositories, Worktree layout, Danger) | untouched                                                        | Settings for the picked project.                                                                   | The same.                                                                                                                                                         | `apps/web/src/components/settings/ProjectSettingsPanel.tsx`                                                         |
| `phone-1`     | Phone Projects       | Title "Projects", Back and the filter button                                            | untouched                                                        | The title, Back, and a filter menu that lists machines and project names.                          | The same; the menu is no longer the only way to pick a project.                                                                                                   | `apps/mobile/src/features/settings/components/SettingsScreen.tsx`, `components/SettingsEnvironmentFilterHeader.tsx` |
| `phone-2`     | Phone Projects       | "Choose a project with the filter above to manage its name, checkouts and removal."     | changed                                                          | The only content on the screen: a sentence pointing at the filter.                                 | "Choose a project to manage its name, checkouts and removal.", now sitting above a list.                                                                          | `apps/mobile/src/features/settings/SettingsProjectOverviewRouteScreen.tsx`                                          |
| `phone-new-a` | Phone Projects       | (none)                                                                                  | new, after `phone-2`                                             | Nothing.                                                                                           | An "All / Missing on a machine" filter with counts.                                                                                                               | `apps/mobile/src/mtalk/projects/` (new)                                                                             |
| `phone-new-b` | Phone Projects       | (none)                                                                                  | new, after `phone-new-a`                                         | Nothing: the screen has no project list.                                                           | A list of projects; each row shows the icon, the name, one line saying which machines have it or lack it, and Add when one machine lacks it.                      | `apps/mobile/src/mtalk/projects/` (new)                                                                             |
| `phone-new-c` | Phone Projects       | (none)                                                                                  | new, after `phone-new-b`                                         | Scratch folders are only names in the filter menu.                                                 | A "No project" group with one row per machine's scratch folder, with no parity.                                                                                   | `apps/mobile/src/mtalk/projects/` (new)                                                                             |
| `phone-d0`    | Phone project page   | (none)                                                                                  | new, before the project header                                   | Getting back to "no project picked" takes the filter menu.                                         | An "All projects" link that returns to the list.                                                                                                                  | `apps/mobile/src/features/settings/SettingsProjectOverviewRouteScreen.tsx`                                          |
| `phone-d1`    | Phone project page   | Project header (icon, name, "N checkouts")                                              | changed                                                          | The icon, the name and a checkout count.                                                           | The same, and the count line adds "not on N machines" when some lack it.                                                                                          | `apps/mobile/src/features/settings/SettingsProjectOverviewRouteScreen.tsx`                                          |
| `phone-d2`    | Phone project page   | Project (Name)                                                                          | untouched                                                        | Renames the project.                                                                               | The same.                                                                                                                                                         | `apps/mobile/src/features/settings/SettingsProjectOverviewRouteScreen.tsx`                                          |
| `phone-d3`    | Phone project page   | Organize (Pin, Archive project)                                                         | untouched                                                        | Pins or archives the project.                                                                      | The same.                                                                                                                                                         | `apps/mobile/src/features/settings/SettingsProjectOverviewRouteScreen.tsx`                                          |
| `phone-d4`    | Phone project page   | Checkouts                                                                               | changed                                                          | One row per connected machine that has the project, with its path and Remove checkout.             | The same rows, plus one row for each machine that lacks it, saying "Not on this machine" with "Add to this machine".                                              | `apps/mobile/src/features/settings/SettingsProjectOverviewRouteScreen.tsx`                                          |
| `phone-d5`    | Phone project page   | Repositories                                                                            | untouched                                                        | The folders the project covers on each machine.                                                    | The same.                                                                                                                                                         | `apps/mobile/src/features/settings/ProjectRepositoriesSection.tsx`                                                  |
| `phone-d6`    | Phone project page   | Danger                                                                                  | untouched                                                        | Removes the project or a checkout.                                                                 | The same.                                                                                                                                                         | `apps/mobile/src/features/settings/SettingsProjectOverviewRouteScreen.tsx`                                          |

### States

One state per machine per project. Desktop shows it in the cell and in Checkouts; the phone shows it
in the row's line and in Checkouts. Every state is spelled out on hover (web) or in Checkouts.

| State                        | Desktop cell                                                             | Phone line                        | When                                                                                               | Way out                                                                                                               |
| ---------------------------- | ------------------------------------------------------------------------ | --------------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Present                      | ✓                                                                        | "On both machines"                | A project for this repository is registered there and the machine is connected                     | Open the project; Checkouts shows the path                                                                            |
| Present, several checkouts   | ✓ and a count                                                            | same                              | More than one project there shares the repository                                                  | Checkouts lists each path                                                                                             |
| Missing, can add             | "+ Add"                                                                  | "Not on m1" and Add               | Machine connected, the row has a remote URL, this device may clone there                           | Add: clone flow below                                                                                                 |
| Missing, no remote           | "No Git remote"                                                          | "No Git remote · can't be cloned" | The folder has no remote anywhere                                                                  | Publish it from the machine that has it (existing Publish repository), or add the folder by hand on the other machine |
| Missing, repository is there | "Repository is there"                                                    | same                              | The row is a subfolder project and the machine has the repository but not that folder as a project | Add project on that machine and pick the folder                                                                       |
| Missing, not allowed         | "Can't add from this device"                                             | same                              | The device's pairing lacks the source-control or project permission there                          | Change the device's access on that machine (Settings → Sharing & access)                                              |
| Missing, machine too old     | "Update mTalk on m1"                                                     | same                              | Its server has no tracked clone                                                                    | Update that machine                                                                                                   |
| Cloning                      | "Cloning 42%" with Cancel; "No progress for a while" when Git goes quiet | "Cloning 42% · m1"                | A tracked clone is running there                                                                   | Cancel removes the partial folder                                                                                     |
| Copying files                | "Copying files…" (web and desktop)                                       | not shown; mobile copies no files | Clone done, ignored files being written                                                            | Finishes by itself; failures list the files                                                                           |
| Clone failed or cancelled    | "Failed" and Retry                                                       | "Couldn't add to m1"              | The tracked clone ended without finishing                                                          | Retry, or Remove (deletes the empty project there); Git's message is in Checkouts                                     |
| Offline, last known          | dim ✓ or dim "Missing"                                                   | "… · offline, last known"         | Machine saved on this device but not connected                                                     | Connect it in Environments; no Add while offline                                                                      |
| Unknown                      | ?                                                                        | "Checking m1…"                    | Saved machine whose list this device has never loaded, or is still loading                         | Resolves once the list arrives                                                                                        |
| Not paired                   | no column; named under the list                                          | not shown                         | Fleet Mac this device has no saved connection to                                                   | Pair it in Environments                                                                                               |

Two edge cases:

- **Mac restarted after a failed clone.** The clone record is in memory, so after a restart the
  target has a project with an empty folder and no repository identity. It shows as its own row with
  no remote, and the repository's row still says Missing. Adding again into the same folder reuses
  that project (t3code#33439), so the normal action repairs it.
- **Clone in progress has no identity yet.** The new project gets its identity when the clone ends
  (`apps/server/src/ws.ts:3324`). Until then the cell is matched to its row through the clone
  record's remote URL and the project id the view started, and that project is kept out of the list
  as a row of its own while its clone record exists.

### Clone flow

1. The owner clicks "+ Add" in a cell or "Add to this machine…" in Checkouts (web and desktop), or
   taps Add on a row or in Checkouts (mobile).
2. **Web and desktop:** the existing "Add to another machine" dialog opens with the target set. The
   source is the row's project on a connected machine, this Mac first. It shows the remote URL, SSH
   or HTTPS, the folder on the target (default: the target's Add project base directory plus the
   repository folder name; editable), and the ignored files to copy with `.env*` ticked. If no
   machine that has the project is connected, the dialog still clones; the file list is not offered.
   **Mobile:** the existing clone destination screen opens for that machine with the URL filled in.
   No file copy on mobile.
3. The target machine registers the project and clones with its own Git credentials. Nothing secret
   leaves the source machine; the URL is sent with any login stripped.
4. Settings stays open (one small option added to the dialog; today it jumps to a new thread in the
   cloned project, which would close Settings). The cell or row shows progress from the target's
   clone stream, then ✓. The usual clone toast and the composer banner on that project keep working.
5. **Failure.** The state turns to Failed with Git's own message in Checkouts. Common causes:
   - _No credentials on the target_ (private repository, no SSH key or credential helper there): the
     message from Git, plus "sign in under Settings → Source control on m1, or use SSH, then Retry".
     A GitHub HTTPS failure is already retried over SSH once (t3code#47239).
   - _Folder exists and is not empty:_ if it already holds a checkout of the exact same repository,
     mTalk links that folder without cloning (and without copying ignored files). If it holds a
     different repository or non-git files, pick another folder (Retry reopens the dialog).
   - _Machine went offline mid-clone:_ the state falls back to Offline; on reconnect it shows what
     the machine reports.
6. **Undo.** A finished clone is an ordinary checkout: Remove in the same Checkouts section, as
   today.

### Agents and scheduled tasks

The same capability stays reachable without the UI, through the existing tools:

- `mtalk_fleet_repos` gains the list of machines the answering Mac knows (label, reachable, last
  synced), so "missing on m1" can be read from one call. Requires PR 5 to be right.
- `mtalk_fleet_ensure_repo` (with `environmentId` for another machine) starts the same tracked clone
  the UI uses, so it has progress, the mid-clone thread guard, cancel and retry, and waits for the
  result by default. It is allowed for linked callers the way `t3_project_create` is, because it
  only adds.
- The clone-start steps that live inline in the WebSocket handler (`apps/server/src/ws.ts:3302-3339`)
  move into one server function used by the handler and by `ensureRepo`.
- A scheduled task can then run "list repositories missing on any machine and tell me", or a queue's
  preflight can call `mtalk_fleet_ensure_repo` before it starts. Neither is built in v1; both become
  possible.
- Tool descriptions change in PR 6, so the `evals/` cases for these tools run before it merges.

## Contracts and services touched

| PR  | Package                                                                                                      | Change                                                                                                                                                                          |
| --- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `packages/client-runtime/src/mtalk/projectParity.ts` (new)                                                   | Pure function: project groups, machines and clone records in; one state per machine per group out, plus the "missing" counts. Unit-tested. No wire change                       |
| 1   | `apps/web/src/mtalk/projects/` (new)                                                                         | The list with machine columns, the filter, the "Not on <machine>" group, the unpaired note, and the missing-machine rows for Checkouts. Read-only                               |
| 1   | `apps/web/src/components/settings/ProjectsSettings.tsx`, `ProjectSettingsPanel.tsx` (upstream files)         | One hook each: the project chooser renders the fork's list, and Checkouts renders the fork's missing-machine rows after its own                                                 |
| 2   | `apps/mobile/src/mtalk/projects/` (new)                                                                      | The project list, the filter, the "No project" group, and the missing-machine rows for Checkouts. Read-only                                                                     |
| 2   | `apps/mobile/src/features/settings/SettingsProjectOverviewRouteScreen.tsx` (upstream file)                   | Three hooks: the list replaces the empty sentence, the "All projects" link, and the missing-machine rows in Checkouts                                                           |
| 3   | `apps/web/src/components/AddProjectToMachineDialog.tsx` (upstream file)                                      | One option: stay on the current page after the clone starts                                                                                                                     |
| 3   | `apps/web/src/mtalk/projects/`                                                                               | Add, progress, cancel, retry, reasons                                                                                                                                           |
| 4   | `apps/mobile/src/mtalk/projects/`                                                                            | Add pushes the existing `AddProjectDestination` route; progress, cancel, retry, reasons                                                                                         |
| 5   | `apps/server/src/mtalk/fleet/FleetIndexDb.ts`, `FleetIndexer.ts`                                             | Replace a machine's presence on every sync (C1); key presence by project (C2); host in the key for non-GitHub hosts (C3)                                                        |
| 5   | `packages/contracts/src/mtalk/fleet.ts`                                                                      | `FleetListReposResult.machines` (optional); `presentOn` may list a machine more than once                                                                                       |
| 6   | `apps/server/src/project/` (upstream folder), `apps/server/src/ws.ts`                                        | Clone start as one function                                                                                                                                                     |
| 6   | `apps/server/src/mtalk/fleet/FleetService.ts`, `FleetMcpToolkit.ts`, `packages/contracts/src/mtalk/fleet.ts` | `ensureRepo` uses the tracked clone; optional `wait`; result status gains `cloning` (only returned when `wait` is false, so older clients never see it); linked callers allowed |

Upstream-owned files that change get an entry in `mtalk/FORK-CHANGELOG.md`. All user-facing copy goes
through the web and mobile translation catalogs.

**Performance.** The web list makes one fleet catalog request when opened to name unpaired Macs,
with no polling. Presence is derived from project lists and clone streams the app already subscribes to (web subscribes to every machine's clone stream today,
`apps/web/src/components/ProjectCloneToastCoordinator.tsx:37`). Mobile subscribes per machine while
the screen is open; the streams are released as other consumers' are. The derivation is one pass over a few hundred projects at most; the list
is under a few hundred rows and is not virtualized, as today. Server side, PR 5 adds one delete per
peer sync; the peer feed's repository list is already sent whole each minute (about 200 bytes per
repository).

**Surfaces checked.** Entry points: Settings → Projects on every client, the settings search, and a
command palette entry that opens the page with the "Missing on a machine" filter on; a link from the
Fleet Repo Catalog card in Environments, which otherwise stays as it is; no keybinding. Clients: web,
desktop (same page), phone, iPad and Android (same screen). Providers: none involved. Agents: the two
fleet tools. Reverse states: cancel, retry, remove a failed clone, Remove checkout, "All projects" on
the phone. Connection modes: any saved machine, over LAN, Tailscale or tunnel, since the client talks
to each machine directly. Languages: new copy on web and mobile. Docs: this file and the workstream
table.

## PR plan

Small PRs, in order. 1 to 4 are client-only. 5 and 6 are server-only and can run alongside.

1. **Desktop, read-only.** Shared parity model with tests; machine columns, filter and the "Not on
   <machine>" group on Settings → Projects; missing-machine rows in Checkouts, without Add. Proof:
   two dev servers on this Mac standing in for two machines, screenshots of every state that needs
   no clone.
2. **Phone, read-only.** The project list, the filter, "All projects", missing-machine rows in
   Checkouts. Useful alone: it gives the phone a project list. Proof: simulator paired to both dev
   servers, phone and iPad widths.
3. **Add on desktop.** Dialog option, clone states in cells and Checkouts, reasons. Proof: clone a
   public and a private repository between the two dev servers; a failure with no credentials; a
   cancel; a retry.
4. **Add on the phone.** Proof: the same four cases from the simulator.
5. **Catalog is correct.** C1 to C3, machines in `mtalk_fleet_repos`. Proof: tests in
   `Fleet.test.ts` for remove, second checkout, non-GitHub host.
6. **`ensure_repo` uses the tracked clone.** Proof: tests, the evals, and one real call from a thread
   on one dev server to the other.

After PR 5, the web catalog card and the palette group read correct data with no change of their own.

## Out of scope for v1

- Any automatic parity: "keep these on every machine", clone on first use, nightly repair.
- Syncing project settings, scripts, icons or pins between machines.
- Whether checkouts are on the same branch or commit.
- "Add all missing to m1" in one action (see D7).
- Copying folders that have no Git remote.
- Columns or rows for fleet Macs not paired with this device.
- Rows for catalog entries that are on no machine (see D2).
- Copying ignored files (`.env`) when adding from the phone.
- Changing the Fleet Repo Catalog card in Environments.

## Decisions

All settled by the owner on 2026-12-08, who took the recommended option for each. Round 1's D1 (where
the view lives) was settled the same day: the existing Projects page. Also settled: with more than
three machines, the desktop and phone views swap which three are shown instead of scrolling or
shrinking.

| #   | Decision                                        | Chosen                                                                                                                                                          | Not chosen                                                                                                                                                     |
| --- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Desktop row shape                               | One aligned cell per machine, with machine names in a header row (a matrix inside today's list)                                                                 | One status line per row, as on the phone ("Not on m1" and Add). Narrower and the same at any machine count, but nothing lines up to scan down a machine        |
| D2  | Which rows exist                                | Projects that are on at least one machine                                                                                                                       | Also repositories listed in the fleet catalog (`repos.json`) that are on no machine, as rows that are missing everywhere. Needs one server call and PR 5 first |
| D3  | Adding from the phone                           | Add on the list row (when one machine lacks it) and in Checkouts. No ignored-file copy                                                                          | Add only in Checkouts, keeping list rows plain; or read-only on the phone                                                                                      |
| D4  | After Add                                       | Stay in Settings and watch the state change                                                                                                                     | Jump to a new thread in the cloned project, as Run on does today                                                                                               |
| D5  | Different paths on different machines           | Shown in Checkouts and on hover, never flagged                                                                                                                  | Flag rows whose folder differs from the fleet catalog's expected folder                                                                                        |
| D6  | Agents working through a limited link           | Same rule as `t3_project_create`: a full-access link may add a repository; a limited link is refused (see the C6 note). Kept by Mark on 2026-12-08 after review | Allow limited links too, which would also open the project and attachment tools to them                                                                        |
| D7  | Bulk add                                        | Later: "Add all N…" on the "Not on <machine>" group, with a confirm list                                                                                        | In v1                                                                                                                                                          |
| D8  | Offline machines                                | Shown from their last-known list, dimmed, on every client. On the phone this is new: mobile Settings ignores offline machines today                             | Keep the phone to connected machines only; desktop shows "?" until the machine reconnects                                                                      |
| D9  | Default folder for agent clones (`ensure_repo`) | Keep the catalog and per-machine overrides, then fall back to the machine's Add project base directory, so the UI and agents agree                              | Keep the separate fleet `defaultCloneRoot` (`~/Documents`)                                                                                                     |
| D10 | A machine picked in the scope bar               | The list keeps that machine's projects and adds a "Not on <machine>" group below them                                                                           | Leave it as today: projects that machine lacks stay hidden, and parity is only visible under "All environments"                                                |

Decided without asking, because either choice is small and easy to change: the filter defaults to
"All"; presence is judged by repository even when a checkout is kept separate; "No project" folders
are listed with no parity.

## Built and proved (2026-12-08)

All six PR plan items landed together on `feat/project-parity`. Proved live on two local servers
standing in for two machines, in the browser and on the iPhone Duo simulator (folded):

- Desktop: machine columns, Add with the dialog staying in Settings, a finished clone turning the
  cell to a check, cloning with Cancel, Failed with Retry and Git's message in Checkouts, the
  "Not on <machine>" group, the Machines swap at narrow width, an offline machine, and the
  catalog-card and command-palette entries opening the list filtered to missing.
- Phone: the list with its filter, the Machines row with five saved machines (three offline), a
  project's page with every machine in Checkouts, and Add from Checkouts returning to Settings.
- Server: a removed project leaves the catalog after a sync, a second checkout is kept, and the
  catalog's "Clone here" goes through the tracked clone. The three fleet eval cases pass 9/9 on Sol.

## Not verified

- An agent adding a repository on another machine over a real link. The forwarding is covered by
  an in-process MCP test only.
- The fleet evals on Claude models (no Anthropic key in this checkout).
- Android, and the iPad split view.
- The live phone capture is an iPhone Duo, folded. The ordinary-phone layout in the mockup is an
  approximation of where the same controls sit.
- The Import card in the owner's screenshot names the machine "M2 MacBook Pro" while the scratch
  rows say "MacBook Pro". The mockup keeps both as shown; which label the columns would use
  for this Mac was not checked.
- Whether the cached project list for an offline machine carries a time, for "last seen 2h ago". If
  not, the header says "offline" only.
- Whether a client can turn a clone record's remote URL into exactly the key the server computes,
  for every forge (GitLab and Bitbucket SSH aliases have special cases server-side). The view also
  matches by the project id it started, which covers clones started from the view.
- How an archived project appears in the client's project list.
- C6, corrected while building: `t3_project_create` and `t3_project_clone` also need a full-access
  link; a limited link is refused for them too. What was different is that `mtalk_fleet_ensure_repo`
  refused every linked caller. It now follows the same rule as `t3_project_create`, so D6 is
  applied as "like `t3_project_create`": full-access links may add, limited links stay refused.
  Loosening the shared rule would also open project and attachment tools to limited links.
- D6, revisited 2026-12-08: opening only the fleet add to limited links was built and reviewed over
  four rounds and dropped. The clone's folder and URL come from inputs a lower-trust caller can
  steer: the Add project folder (an agent can change it without approval) and the peer-synced
  catalog (`path`, `dir`, `remoteUrl`). So a limited link could be made to clone into a folder that
  runs code as the owner, such as `~/.config/git` or `~/Library/LaunchAgents`. A safe version would
  ignore catalog placement and URL below full access and make the Add project folder need approval.
  Two guards from that work shipped for every caller of the fleet add: no clone into a folder named `.git`, and no
  `.` or `..` segment in a repository name.
- Whether the owner's machines are all linked to each other and set to `mirror`; PR 5 and 6 only
  help agents on Macs that are.
- Upstream discussions were searched by keyword through the API; a discussion using other words
  could have been missed.
