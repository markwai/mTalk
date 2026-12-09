# Fleet machines: CPU, memory and disk for every machine

Status: **Built; app proof pending** (plan signed off 2026-12-08: D1 in the card, D2 colour on strain, D3 dimmed status, D4 mobile in this build).

## Upstream Prior Art

Checked `pingdotgg/t3code` PRs on 2026-12-08 (`gh search prs`: "host resources", "machine load", "resource monitor", "fleet"). Issue search returned nothing; Discussions were not searched.

- pingdotgg/t3code#49487 (open): fleet table in Settings with CPU, memory, disk, uptime per machine. Not adopted here; it arrives by sync and covers the Settings surface (row E3).
- pingdotgg/t3code#51360 (closed, opened upstream by mistake from a fork): a Machines page with one card per machine. Same idea on a separate page; not adopted.
- pingdotgg/t3code#30610 (closed): free disk / RAM / pending OS updates in machine pickers. Not adopted.
- Already merged and reused: `server.getHostResources`, the pressure stream, and the per-thread Machine load block.

## Options Considered

1. A section in the thread details header card under account usage (chosen).
2. A separate header pill with a popover. More new UI for the same lines.
3. Wait for upstream #49487. Settings only; not visible while working in a thread.
4. An external collector (Netdata, Beszel, node_exporter). Each mTalk server already samples locally; nothing gained for three readings.

## Decision

Web and desktop: a collapsible Machines section in the header card, fork-only code under `apps/web/src/mtalk/`. Mobile: one reading line per machine in the fleet list, under `apps/mobile/src/mtalk/`. No server or contract change. One change, landed directly on `main`.

## Implementation

- **Shared pure logic & tests:**
  - `packages/client-runtime/src/mtalk/fleetMachines.ts` — `deriveFleetMachineReading`, `machineDotTone`, `sortFleetMachines`, `formatCompactBytes`, plus `summarizeHostStorage` and `percentOf` (re-exported by `apps/web/src/components/chat/ThreadDetailsMachineLoad.logic.ts`).
  - `packages/client-runtime/src/mtalk/fleetMachines.test.ts` — unit tests for neutral-vs-strain colouring, io stalls on CPU, multi-volume disk warnings, disconnected stale-data suppression, partial/older-server snapshots, collapsed dot states, sorting (including auto-balance), and compact byte formatting.
- **Web / desktop:**
  - `apps/web/src/components/chat/useLiveHostResources.ts` — shared visibility/connection-gated polling hook and stale-sample guard reused by both `ThreadDetailsMachineLoad.tsx` and `ThreadDetailsFleetMachines.tsx`.
  - `apps/web/src/mtalk/machines/ThreadDetailsFleetMachines.tsx` — collapsible Machines table with bar cells, free disk column, collapsed status dots with per-dot spoken labels, keyboard-focusable non-clickable rows with tooltips, and `localStorage`-persisted collapse state (`mtalk:thread-details-machines-collapsed`).
  - `apps/web/src/mtalk/machines/ThreadDetailsFleetHeader.tsx` — shared header card hosting account usage (`ThreadDetailsAccountUsageSections`) above Machines under one height cap and scroll container, rendering whenever either section has rows.
  - `apps/web/src/components/chat/ThreadDetailsPanel.tsx` — passes `ThreadDetailsFleetHeader` with `activeEnvironmentId={props.autoEnvironmentLabel ? null : props.environmentId}`.
- **Mobile:**
  - `apps/mobile/src/mtalk/FleetMachineReading.tsx` — single-line CPU %, memory %, and free disk reading coloured on strain for connected machines, using `serverEnvironment.liveHostResources` with the same stale-sample guard.
  - `apps/mobile/src/mtalk/GitHubFleetSection.tsx` — mounts `FleetMachineReading` on each machine row and gates polling on `useIsFocused() && useAppForeground()`.

## Local proof

- Web: isolated `.mtalk` dev server, real client pass with at least two environments (one connected, one not), screenshots of expanded, collapsed, strained (stubbed pressure), no-accounts, and hidden-tab pause (no `server.getHostResources` requests while hidden or collapsed).
- Mobile: device or simulator pass of the Connections screen with one connected and one not-connected machine.
- Unit tests only for new pure logic that clears the keep bar in `docs/internals/15_testing.md`.
- Left to staging: nothing.

## What users will hit

**Goal:** from any thread on web or desktop, Mark sees CPU, memory and disk for every machine in his fleet at a glance in the upper-right thread details card, and can tell which machine is strained, without opening each one.

**Out of scope:** history graphs, temperature / GPU / network, new alerts, stored readings for offline machines, any server or wire change.

Columns: When · Who chose · Type · Why.

## A. See every machine

| #   | Case                                           | What happens                                                                                                                                                                    | When       | Who chose       | Type            | Why                                                                                                                                                         |
| --- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | --------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | Thread details card showing                    | A "Machines" section sits in the header card under the account usage table: one line per machine with name, CPU / Mem / Disk as % used, and free disk                           | this build | user asked      | **decision D1** | "Upper right, similar to my usage check"                                                                                                                    |
| A2  | No usage accounts, or usage tracking off       | Machines still shows; the header card renders with only that section                                                                                                            | this build | agent chose     | consequence     | Today the header returns nothing without accounts (`ThreadDetailsAccountUsage.tsx:94`)                                                                      |
| A3  | Only one machine                               | The section still shows, with that one line                                                                                                                                     | this build | agent chose     | consequence     | The per-thread "Machine load" block is off by default, so hiding would leave nothing; no threshold also means no flicker when a machine is added or removed |
| A4  | Line order                                     | The machine this thread runs on first with its name emphasised, then the rest by name                                                                                           | this build | agent chose     | consequence     | Stable order; lines do not jump as load changes                                                                                                             |
| A4b | New thread set to pick a machine automatically | No machine is emphasised until one is chosen; lines sort by name                                                                                                                | this build | agent chose     | consequence     | There is no "this thread's machine" yet                                                                                                                     |
| A5  | Many accounts and machines                     | Accounts and machines share the header's existing height cap and scroll                                                                                                         | this build | agent chose     | consequence     | The cap lives inside the account table today (`:102`) and must be lifted to cover both                                                                      |
| A6  | Hover or keyboard focus on a line              | Tooltip: CPU count, used / total memory, free / total disk (each disk when there are several), and a plain sentence for any strain. Lines are focusable but do nothing on click | this build | agent chose     | consequence     | Same detail as today's Machine load tooltips                                                                                                                |
| A7  | Which disk                                     | The volume mTalk keeps its data and worktrees on, falling back to all disks combined, exactly as today's Disk gauge                                                             | this build | already existed | consequence     | `ThreadDetailsMachineLoad.logic.ts:70`                                                                                                                      |
| A8  | Collapse the section                           | Shrinks to one dot per machine; choice remembered on this device; this section stops reading machines while collapsed. Collapsing is the only off switch                        | this build | agent chose     | consequence     | Mirrors the account sections                                                                                                                                |

## B. Colour

| #   | Case                     | What happens                                                                                                                                                                                          | When       | Who chose       | Type            | Why                                                                                              |
| --- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | --------------- | --------------- | ------------------------------------------------------------------------------------------------ |
| B1  | Cell colour              | Neutral fill normally. Amber / red only when the machine itself reports that resource as elevated / severe: memory or CPU work is waiting, or disk is low on free space. A high % alone stays neutral | this build | agent chose     | **decision D2** | A Mac at 90% memory is healthy; the per-thread block and sidebar warning already colour this way |
| B2  | CPU cell                 | Also turns amber / red for storage (io) stalls                                                                                                                                                        | this build | already existed | consequence     | Today's block does this (`ThreadDetailsMachineLoad.tsx:183`)                                     |
| B3  | Red Disk cell at a low % | Possible when a second volume is the full one; the tooltip names the free space that triggered it                                                                                                     | this build | already existed | consequence     | Disk pressure follows the fullest mTalk volume                                                   |
| B4  | Collapsed dot            | Green calm, amber elevated, red severe; hollow when not connected or when the machine sends no pressure. Each dot has a spoken label with the machine name and state                                  | this build | agent chose     | consequence     | Missing data must not read as healthy                                                            |

## C. Not connected, old, or failing

| #   | Case                                                                                                  | What happens                                                                                                                     | When       | Who chose       | Type            | Why                                                   |
| --- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------- | --------------- | --------------- | ----------------------------------------------------- |
| C1  | Saved machine that is not connected                                                                   | Dimmed line with the app's existing status words (Offline, Connecting…, Waiting for approval, and so on), no numbers, hollow dot | this build | agent chose     | **decision D3** | No stale numbers; nothing stores a last reading       |
| C2  | Machine switched off in Settings                                                                      | Not listed                                                                                                                       | this build | agent chose     | consequence     | It is not part of the working fleet until switched on |
| C3  | First read still loading, read fails or times out, CPU not sampled yet, or an older server omits disk | That cell shows "–"                                                                                                              | this build | agent chose     | consequence     | One missing value should not hide the line            |
| C4  | Machine reconnects                                                                                    | Cells stay "–" until a reading newer than the drop arrives; old pressure colours are not shown while disconnected                | this build | already existed | consequence     | Same guard as today's block and the sidebar warning   |

## D. Cost

| #   | Case                                                      | What happens                                                                                                               | When       | Who chose       | Type        | Why                                                                       |
| --- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------- | --------------- | ----------- | ------------------------------------------------------------------------- |
| D1r | Refresh                                                   | Every 15 s per connected machine while the section is expanded, the window is visible, and the thread is the one on screen | this build | agent chose     | consequence | The existing shared reading; the thread's own machine costs nothing extra |
| D2r | Hidden tab, or a thread kept open behind Settings / Usage | No reads                                                                                                                   | this build | already existed | consequence | Same pauses as today's block                                              |
| D3r | Server                                                    | No change; no new wire fields                                                                                              | this build | agent chose     | consequence | Everything needed is already served                                       |

## E. Mobile, and not in this build

| #   | Case                                                                       | What happens                                                                                                                                                                                                                                                                                 | When       | Who chose                           | Type                                     | Why                                                                                       |
| --- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ----------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------- |
| E1  | iOS / Android                                                              | Each machine in the fleet list on the Connections screen gains one line: CPU %, memory %, free disk, coloured on strain as on web. Not-connected machines keep their existing "Not connected from this device" text and show no numbers. Reads every 15 s only while that screen is in front | this build | user asked (placement: agent chose) | **decision D4** (signed off: this build) | Mobile has no thread details card; the fleet list is where each machine already has a row |
| E1b | Mobile home-screen pressure pill                                           | Unchanged                                                                                                                                                                                                                                                                                    | no change  | already existed                     | consequence                              |                                                                                           |
| E2  | Per-thread "Machine load" block, sidebar "Machine overloaded" warning      | Unchanged                                                                                                                                                                                                                                                                                    | no change  | already existed                     | consequence                              |                                                                                           |
| E3  | Fleet table in Settings → Connections                                      | Not built here                                                                                                                                                                                                                                                                               | later      | agent chose                         | consequence                              | Upstream pingdotgg/t3code#49487 (open) does it and arrives by sync                        |
| E4  | Temperature, GPU, network, battery, history graphs, low-disk notifications | Not built                                                                                                                                                                                                                                                                                    | never      | agent chose                         | consequence                              | Not asked for; each needs new server work                                                 |
| E5  | Other languages                                                            | New copy is translated in the web catalogs                                                                                                                                                                                                                                                   | this build | already existed                     | consequence                              | Repo rule                                                                                 |
