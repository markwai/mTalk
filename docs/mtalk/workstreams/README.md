# Pods (formerly Workstreams)

Pods replaces mTalk's v1 parallel Workstreams stack (~24k LOC of custom tags, goal dashboards, lane views, briefs, and custom routing MCP tools) with a thin, low-drift layer built directly on upstream T3 Code's **Thread Groups** primitive (`ThreadGroup` + `SidebarThreadGroup` / mobile `ThreadListGroupHeader`).

## Problem & Goal

Workstreams v1 duplicated grouping state (`ws:<name>` / `ws~:<name>` tags, custom sidebar lists, Overview/Goals/Ungrouped pages, custom `mtalk_workstream_*` MCP tools, and a dedicated mobile tab slot), causing high upstream sync friction once upstream T3 Code shipped native Thread Groups.

The goal of **Pods** is to adopt upstream Thread Groups verbatim for storage, sync, visual layout, drag/drop, rename, settle, and handoff—and keep only two focused mTalk additions:

1. **Automatic grouping** (Tier-1 deterministic PR/branch/worktree rules + Tier-2 cheap-model topic clustering writing straight to upstream `thread.group.set` with `expectedGroup: null` CAS and user-wins opt-out).
2. **Top-level Orchestrator chat per Pod** (a real mTalk scratch thread with deterministic ID `pod-orch:<groupId>` + `group: G`, lazy draft until first send, live per-turn `<mtalk_pod_orchestrator>` context injection across all providers, and clickable member chips opening member threads in the right panel).

## Upstream Prior Art

Researched `pingdotgg/t3code` PRs, issues, and discussions (2026-12-16):

- **Upstream Thread Groups (merged on `upstream/main`):** Native `ThreadGroup` (`id`, `name`, `color`, `icon`), `thread.group.set` / `thread.group.update` RPCs, `SidebarThreadGroup`, mobile `ThreadListGroupHeader`, peer handoff preservation, and MCP `t3_thread_organize`. **Adopted directly** as the sole group storage and UI primitive.
- [`pingdotgg/t3code#51513`](https://github.com/pingdotgg/t3code/pull/51513) (open — per-group branch/worktree globs + title-piggyback topic filing into existing groups only): does not create new groups across ungrouped threads or run cross-machine PR/worktree clustering. We keep our two-tier `PodOrganizer` writing to upstream `thread.group.set` so it stays compatible if `#51513` lands.
- [`pingdotgg/t3code#55363`](https://github.com/pingdotgg/t3code/pull/55363) (open — MCP reorder in sidebar group) and [`pingdotgg/t3code#51327`](https://github.com/pingdotgg/t3code/pull/51327) (open — grouped row layout): compatible because Pods uses upstream `ThreadGroup` directly.
- [`pingdotgg/t3code#14764`](https://github.com/pingdotgg/t3code/pull/14764) (closed unmerged — orchestrator chats): upstream did not ship a group-level orchestrator thread, so mTalk owns the lightweight `pod-orch:<groupId>` convention + `ProviderTurnStartService` turn-context hook.

## Design Decisions

- **Naming:** **Pods** everywhere (`Threads | Pods` switcher, **Settings → Pods**, Pod Orchestrator chat). Persisted setting keys `workstreamsEnabled`, `workstreamModelSelection`, and `workstreams.sqlite` are preserved for zero-breakage upgrades.
- **`Threads` vs `Pods` tabs:**
  - `Threads` strips `group` from rendered rows so it stays aligned with upstream T3 Code's default flat sidebar (Boring sidebar project folders still apply if enabled in Labs).
  - `Pods` renders upstream Thread Groups (suppressing Boring sidebar project folders), hides active Pod orchestrators from child rows, and surfaces them via the Pod heading.
- **Heading click behavior:** Clicking the chevron toggles collapse/expand; clicking the Pod heading body expands the chevron (if collapsed) AND opens that Pod's Gravity Well Home (on web/desktop, the Pod's orchestrator `ChatView`—or a standard group draft targeting `pod-orch:<groupId>:<shortId>`—using the exact same composer with zero duplicate input code; on mobile, `PodOrchestratorDraftScreen` backed by `<ThreadScreenHost>` + `<ThreadScreenBinding>`).
- **Gravity Well Home & Auto-Router:**
  - **Persistent Pod Brief:** Always pinned at the top (`Pod Summary`, `What's Latest` from backward-compatible `mtalk.pods.digest` `lastAssistant`/`lastAssistantAt`, and clickable `What's Next` items with attention count badge).
  - **Three-tier Gravity Well + Contextual Thread Brief:** Member threads sit on `NEAR · NEEDS YOU` (approvals, questions, errors, unread completions), `MID · WORKING` (live turns + subagent badges), and `FAR · QUIET` (calm/settled). On web/desktop, three concentric arcs with permanent spokes converge on the composer; clicking any node opens an anchored Contextual Thread Brief (`About`, `Latest`, `Next`, inline approval actions, `Mark read`, `Reply here`, `Open ↗`) while empty space / `Esc` / `×` clears back to `Auto`. On mobile, the three tiers stack cleanly above the native composer with inline `PendingApprovalCard` approvals and `Mark read`.
  - **Deterministic client-side Auto-Router (`packages/client-runtime/src/mtalk/podGravity.ts`):** When a thread is pinned (`↳ <Thread>`), sending from the standard composer dispatches directly to that child thread (including attachments and voice clips uploaded to the target machine). In `Auto`, prompts match an existing member by PR/branch/title/digest overlap, route cross-Pod questions / slash commands / bare acknowledgements to the Pod orchestrator thread, or create a new child thread in the Pod when unmatched.
- **Orchestrator identity & safety:** Thread ID `pod-orch:<groupId>:<shortId>` created via upstream `thread.turn.start` bootstrap with `group: G`. Requires zero upstream wire contract changes or `statev2.sqlite` migrations, survives archiving/deletion cleanly, and guarantees `<mtalk_pod_orchestrator>` injection on turn 1. If a Pod is dissolved (`group = null`), `isActivePodOrchestrator(thread)` becomes false and the thread surfaces as a normal thread—history is never lost.
- **Orchestrator model default:** Inherits the user's normal default model (changeable per thread in the composer), while background auto-grouping uses the cheap organizer model configured in **Settings → Pods** (`Auto` / `Manual` / specific model).
- **Mobile navigation:** Removed the dedicated slot-2 `Workstreams` tab from the native iOS/Android tab bar (freeing a tab slot) and moved `Threads | Pods` to a segmented toggle at the top of **Chats** (`HomeScreen` and iPad `ThreadNavigationSidebar`).

## Implementation

- **Contracts (`packages/contracts/src/mtalk/pods.ts`, `podRpc.ts`):** 4 RPCs (`mtalk.pods.status`, `mtalk.pods.digest` with optional `lastAssistant`/`lastAssistantAt`, `mtalk.pods.organize`, `mtalk.pods.recordOptOut`).
- **Shared (`packages/shared/src/mtalk/pods.ts`):** `isPodOrchestratorThread`, `isActivePodOrchestrator`, `findPodOrchestrator`, `podOrchestratorThreadId`, `computeRulePodPlacements`, Lucide icon/name sanitization.
- **Server (`apps/server/src/mtalk/pods/`):** `PodDb.ts` (`pod_*` tables in `workstreams.sqlite`), `cheapModels.ts`, `podDigests.ts`, `podPrompts.ts`, `PodOrganizer.ts`, `podOrchestratorContext.ts` (hooked into `ProviderTurnStartService.ts`), `rpc.ts`, and `Pods.test.ts`.
- **Client runtime (`packages/client-runtime/src/mtalk/pods.ts`, `podGravity.ts`, `podRpc.ts`, `pullRequestReviewStatus.ts`):** Organizer election, model option builder, orchestrator environment picker, Gravity Well tier layout, deterministic Pod/Thread Brief builders, client auto-router, digest batching/cache merge, and preserved PR review status lines for the Pull Requests page.
- **Web & Desktop (`apps/web/src/mtalk/pods/`):** `PodAutoEngine.tsx`, `PodSwitch.tsx`, `PodsSettingsPanel.tsx`, `PodOrchestratorStrip.tsx`, `PodOrchestratorDraft.tsx` (thin redirect into standard `ChatView` group draft), `PodGravityWellHome.tsx`, `usePodGravityController.ts`, `usePodMemberDigests.ts`, `palette.tsx`, plus minimal hooks in `Sidebar.tsx`, `SidebarThreadGroup.tsx`, `ThreadGroupDialog.tsx`, `useHandleNewThread.ts`, `useComposerSend.ts`, and `ChatView.tsx`.
- **Mobile (`apps/mobile/src/mtalk/pods/`):** `state.ts`, `PodSegmentedSwitch.tsx`, `PodOrchestratorDraftScreen.tsx` (native `<ThreadScreenHost>` + `<ThreadScreenBinding>` Pod Home), `SettingsPodsRouteScreen.tsx`, plus minimal hooks in `HomeRouteScreen.tsx`, `HomeScreen.tsx`, `ThreadNavigationSidebar.tsx`, and `ThreadListGroupHeader`.
