# Sub-apps

**Status:** exploring. Nothing is built and no direction is signed off.

## Problem & Goal

Every small tool the owner wants across their devices is built into mTalk by hand today. Fleet usage
is the example: a few data readings and one screen took three stacked changes and seven review
rounds, and it still needs a new app build on every device before anyone sees it.

**Goal:** the owner (or an agent in a thread) describes a small tool once, on one Mac, and it shows
up on every device in the fleet without a new mTalk build.

**Out of scope:** a public marketplace, sub-apps from strangers, and replacing mTalk's core screens
(threads, composer, settings).

## What a sub-app is

A folder in the owner's config repo with three parts:

1. **Sources.** What to read and where: an HTTP endpoint or a command, how often, and which Mac runs
   it (every Mac, or one chosen host).
2. **A view.** How any device shows the readings.
3. **Placement.** Where it appears: a tab, a row in Settings, or a panel in a thread.

Fleet usage already has this shape. Its sources are the two hub endpoints and `agy usage`; its host
choice is a file in the config repo; its view is Usage → Limits.

## What exists already

| Piece                               | Where                                                               | State                                                                                   |
| ----------------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Config repo sync between Macs       | `apps/server/src/mtalk/remote/FleetProfileService.ts`               | Shipped. Syncs a profile file and, on the fleet-usage branch, the usage host file       |
| "Which Mac runs this" with fallback | `packages/shared/src/mtalk/usage/host.ts`                           | On the fleet-usage branch. Written for usage only                                       |
| Sources declared as settings        | Upstream user-hosted HTTP quota sources (t3code#41291)              | Shipped upstream. HTTP only, usage shape only                                           |
| Sandboxed pages inside the app      | `apps/server/src/mcpApps`, mobile `McpAppWebView.tsx`, HTML renders | Shipped upstream. Opens inside a thread; not checked whether it can open as its own tab |
| Agents adding MCP servers to mTalk  | `t3_mcp_server_update`                                              | Shipped upstream                                                                        |

## Upstream Prior Art

- t3code#5020 asked for an extension API with lifecycle hooks, settings and UI contributions. It is
  closed as completed; what shipped was not checked.
- t3code#16061, #16045 and #16046 let plugins show statuses on threads. All three were closed
  without merging.
- MCP Apps are live upstream, with open bugs around approvals and sizing (#38950, #40446, #35911).

Reading: upstream supports pages that an MCP server brings into a thread, and has so far declined
generic plugin UI in the app's own chrome.

## Options Considered

| Option                | What the owner writes                                      | View                               | Cost   | Main limit                                                         |
| --------------------- | ---------------------------------------------------------- | ---------------------------------- | ------ | ------------------------------------------------------------------ |
| **1. Recipes**        | A config file: sources plus a mapping onto fixed row types | Native rows, bars, numbers, status | Small  | Only fits tools that look like a list of readings                  |
| **2. Pages**          | A folder: manifest, sources, one HTML page                 | The page, in the existing sandbox  | Medium | Looks like a web page inside the app; no widget or composer access |
| **3. Native plugins** | Code that adds native screens                              | Native                             | Large  | Mobile cannot load new native screens without a new build          |

Option 3 is ruled out: it does not meet the goal on mobile.

### A text-only version (raised by the owner on 2026-12-05)

A sub-app's view could be plain text, which removes most of the view problem.

| Variant               | What it is                                                                                                                                           | Fits                                  | Limit                                                                                             |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------- |
| **0a. Text page**     | The source prints text or Markdown; mTalk shows it and refreshes it. Named actions in the manifest become buttons that run a command on the host Mac | Status boards, lists, tables, reports | No free-form input beyond the declared buttons                                                    |
| **0b. Live terminal** | A real terminal program runs on the host Mac and is shown in mTalk's terminal view                                                                   | Anything already built as a TUI       | Keyboard-driven screens are awkward on a phone; one viewer's keystrokes affect the shared session |

Variant 0a needs no new renderer: mTalk already draws Markdown, including tables, on every client.
A manifest is then a name, a command, a refresh interval, a host rule and a list of actions.
`agy usage` already prints a table that would pass as a text page unchanged.

Variant 0a is the smallest thing that meets the goal and is the recommended starting point. Pages
(option 2) become a later step for a sub-app that outgrows text.

## Would usage fit?

- **The sources: yes.** Hub endpoints and `agy usage` are already close to config. Moving the "run
  this on the host Mac and share the result" part into a general mechanism is mostly a rename.
- **The Limits screen: partly.** A page could draw it. A recipe could draw most of it.
- **The rest: no.** The home-screen widget, the composer's limit panel and auto-resume when a pool
  cools down all read usage directly. Usage readings have to stay a core contract even if the screen
  moves.

So usage is a good test of the sources half and a poor first test of the view half.

## Risks

- **A synced file that says "run this command on every Mac" is remote code execution by design.**
  Anyone who can write to the config repo can run code on the fleet. Each Mac needs a one-time
  approve step per sub-app and per change to its commands.
- **Polish.** The feedback that triggered the Limits redesign (names, grouping, wording) is the
  kind a generic view handles worst.
- **Upstream drift.** The more of mTalk that lives in a fork-only platform, the harder upstream
  syncs get. Building on MCP Apps keeps the fork's share small.

## Open decisions

1. **Level.** Text pages first (recommended), then pages; or start with recipes or pages.
2. **First sub-app.** Something new and low-stakes, or the Limits screen.
3. **Who writes them.** Hand-edited files, or an agent tool that creates and updates a sub-app from
   a thread.
4. **Approval.** Approve on every Mac, or approve once on the Mac that authored it.

## Decision

None yet.
