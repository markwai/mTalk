# mTalk fork changelog

What mTalk changes relative to upstream T3 Code (`pingdotgg/t3code`), one entry per feature. The
`sync-upstream` skill reads this before every merge to say what it will preserve, what upstream will
overwrite, and what conflicts.

**Keep it current.** Any commit that edits an upstream-owned file (anything outside `mtalk/`
directories, `docs/mtalk/`, and `scripts/mtalk/`) adds or updates an entry in the same commit. Code
that lives only in fork-only directories needs an entry only when it adds a new feature.

Each entry has:

- **What it does** for the person using mTalk.
- **Upstream files touched**: the hooks a merge can break. Fork-only files are listed for context.
- **On conflict**: the rule the sync follows without asking.
- **Still works when**: the check that proves the feature survived a merge.

Last synced with upstream: `0e60a16384` (2026-12-16).

## Split app-code overlay updater and Phase 0 macOS window/asset fixes

- **What it does** — Keeps the signed `/Applications/mTalk.app` shell running in place for the ~86% of releases that only change server and/or web JavaScript (`~/.mtalk/overlays/<shellBuildId>/gen-<id>/`), backed by multi-database WAL/SHM snapshots, prepare-before-commit gating, automatic rollback on crash/timeout, active-work refusal with explicit `force` override, a busy-aware "UI updated — Reload" banner, `View → Revert to Bundled App Code` + Startup Recovery escape hatches, and smart local `vp run update:mac`. Phase 0 closes macOS zero-window reveal/activation gaps, returns `404` on missing `/assets/*`, and keys the chunk-reload guard by per-build `VITE_MTALK_BUILD_ID`.
- **Upstream files touched** —
  - **Contracts & shared:** `packages/contracts/src/server.ts` (optional `appCodeBuildId`/`overlayActive`/`releaseTag` on `mtalkBuild`), `packages/shared/package.json` (`./mtalk/overlay` subpath export).
  - **Server:** `apps/server/src/http.ts` (`404` for missing `/assets/*`), `apps/server/src/serviceLauncher.ts` (4 `export` keywords for `backupDatabaseOnce`, `restoreDatabaseBackup`, `discardDatabaseBackup`, `databaseRestorePending`), `apps/server/src/server.ts` (`wrapServiceLauncherClient`), `apps/server/src/binCli.ts` (unlisted `__overlay-db` subcommand), `apps/server/src/ws.ts` (cached `readAboutBuildInfo()`), `apps/server/src/terminal/Manager.ts` (strip `MTALK_OVERLAY_*`, `MTALK_PACKAGED_*`, `MTALK_SHELL_BUILD_ID` from terminal env), `scripts/dev-runner.ts` (strip same overlay env vars).
  - **Desktop:** `apps/desktop/vite.config.ts` (`src/mtalk/overlayHook.ts` CJS entry), `apps/desktop/src/main.ts` (`DesktopOverlay.layer`), `apps/desktop/src/app/DesktopEnvironment.ts` (`overlayHookPath`), `apps/desktop/src/app/DesktopApp.ts` (`second-instance` zero-window `activate`, `ElectronProtocol` `overlay` getter, `setServiceAttached(true)` on service attach, `reconcileAtBoot` & `startWatcher`), `apps/desktop/src/app/DesktopClerk.ts` (`second-instance` zero-window activation), `apps/desktop/src/app/DesktopCliShim.ts` (overlay routing in macOS direct shim, excluding `service`, `__overlay-db`, and `service-state.json` homes), `apps/desktop/src/backend/DesktopBackendConfiguration.ts` (`resolveLaunchOverride` + `claimTrialExit`), `apps/desktop/src/backend/DesktopBackendManager.ts` (`claimTrialExit` dynamic exit hook), `apps/desktop/src/ElectronProtocol.ts` (`overlay` asset directory + `cache-control: no-cache` on overlay HTML), `apps/desktop/src/window/DesktopWindow.ts` (macOS `did-finish-load` reveal fallback, bounded production `did-fail-load` retry skipping `chrome-error://`, `waitingForBackend` splash on `activate`, non-WSL splash copy), `apps/desktop/src/menu/DesktopApplicationMenu.ts` (`View → Revert to Bundled App Code`), `apps/desktop/src/recovery/DesktopStartupRecovery.ts` (`revert-overlay` action), plus desktop translation catalogs.
  - **Web:** `apps/web/vite.config.ts` + `apps/web/src/vite-env.d.ts` + `apps/web/src/lib/chunkReloadGuard.ts` (`VITE_MTALK_BUILD_ID`), `apps/web/src/AppRoot.tsx` (`<UiUpdateBanner />`), plus web translation catalogs.
  - **Fork-only files:** `packages/shared/src/mtalk/overlay.ts`, `packages/contracts/src/mtalk/remote.ts`, `apps/desktop/src/mtalk/{overlayHook.ts,DesktopOverlay.ts,DesktopOverlay.test.ts}`, `apps/server/src/mtalk/overlay/{activeWork.ts,DatabaseTrial.ts,extract.ts,overlayDbCommand.ts,OverlayTrialClient.ts,overlay.test.ts}`, `apps/server/src/mtalk/remote/{MtalkUpdateService.ts,updateCommand.ts}`, `apps/web/src/mtalk/{appUpdate.logic.ts,appUpdateRuntime.tsx,MtalkAppUpdateSection.tsx,UiUpdateBanner.tsx,useMtalkAppUpdates.ts}`, `scripts/mtalk/{compat-hash.ts,build-appcode-overlay.ts,publish-mac-release.sh}`, `scripts/update-mtalk-mac.sh`, `docs/mtalk/split-updater/README.md`.
- **On conflict** — Take upstream's logic in modified desktop/server files and re-apply the thin hooks (`claimTrialExit`, `resolveLaunchOverride`, `wrapServiceLauncherClient`, the 4 `serviceLauncher.ts` exports, `/assets/*` 404, `overlay` protocol getter, `VITE_MTALK_BUILD_ID`, env stripping, and `<UiUpdateBanner />`). Keep `APP_SWAP_SCRIPT` byte-identical across its three copies.
- **Still works when** — `DesktopOverlay.test.ts`, `overlay.test.ts`, `appSwapScript.test.ts`, `MtalkUpdateService.test.ts`, `DesktopWindow.test.ts`, `DesktopCliShim.test.ts`, `ElectronProtocol.test.ts`, `http.test.ts`, `chunkReloadGuard.test.ts`, `appUpdate.logic.test.ts`, `useMtalkAppUpdates.browser.test.tsx`, and `vp run check:mtalk` all pass.

## Daily upstream sync task template

- **Behavior** — Scheduled Tasks offers an editable daily upstream sync template that runs the
  plan phase in a fresh worktree from `origin/main`, with approval-required execution and an
  English plan-only prompt.
- **Upstream files touched** — `apps/web/src/components/settings/ScheduledTasksSettings.tsx`,
  `apps/web/src/components/settings/ScheduledTasksSettings.browser.test.tsx`, and the web
  translation catalogs.
- **On conflict** — Re-add the template, its header action, the approval note, and the saved
  worktree/origin defaults after taking upstream's version.
- **Still works when** — `ScheduledTasksSettings.browser.test.tsx` passes and asserts the saved
  daily schedule, prompt, worktree, and origin defaults.

## Thread groups are always enabled

- **Behavior** — M4 always enables thread groups and removes the Labs switches from web and mobile.
  The compatibility setting remains on the wire for mixed-version clients, but this server
  normalizes persisted, fleet, and managed-policy values back to `true`.
- **Upstream files touched** — `packages/contracts/src/settings.ts`, `packages/contracts/src/environment.ts`,
  `apps/server/src/serverSettings.test.ts`, `apps/server/src/orchestration-v2/Orchestrator.ts`,
  `apps/server/src/mcp/toolkits/thread/handlers.ts`, `apps/web/src/components/settings/LabsSettingsPanel.tsx`,
  `apps/web/src/components/settings/settingsSearch.ts`, `apps/mobile/src/features/settings/ThreadSettingsSections.tsx`,
  `docs/user/thread-sidebar.md`, and the web/mobile translation catalogs.
- **On conflict** — Preserve the enforced `true` value and the wire field for mixed-version
  clients. Remove any reintroduced Thread groups Labs controls and search entry.
- **Still works when** — the server settings and orchestration tests pass, including normalization
  of persisted and explicit `false` values and grouped thread creation.

---

## Mobile Usage and question dictation

- **Behavior** — The thread menu opens compact account limits with reset timers. Usage filters providers across tabs and expands time and model totals. Each editable question uses the configured voice input and keeps submission manual.
- **Upstream files touched** — Mobile `ThreadHeader`, `PendingUserInputCard`, `QuestionAttachments`, `ComposerDictationControl`, `voiceInputSession` and its test, `use-selected-thread-requests`, `thread-task-permissions.test`, `UsageRouteScreen`, `UsageLimitsPooled`, `SegmentedControl.shared`, `mobile-preferences` and translations, both clients’ Usage state, and web `UsageLimits`, `UsageModelDialog` and `usageBreakdown`.
- **On conflict** — Preserve the shared client-runtime Usage helpers, account actions and per-question voice targets. Keep the desktop sidebar’s aligned quota columns on mobile. Compact rows default to 26 points. Larger account rows and time breakdowns use at least 44 points. Check the live request before inserting text.
- **Still works when** — Filtering removes a provider from limits and totals, expanding a model shows its own trend, and dictating into the second answer leaves the first unchanged.

## PR review status line

- **Behavior:** Every open PR row on the workstream page, the workstream sidebar's review lines and the Pull requests page (for thread-linked PRs) shows one status line with ages: "No one has started · requested 6h ago · checks passed 4h ago", "<login> requested changes 1h ago", "Approved by <login> 2h ago · waiting on 2", "Checks running · requested 20m ago", "3 threads open · last reply 2h ago", "No reviewers requested · checks passed 4h ago". Bots never count: a bot-only approval no longer reads as Ready to merge. Unstarted PRs sort first among those waiting on reviewers.
- **Upstream files touched:** `packages/contracts/src/pullRequest.ts` (optional `verdicts[].at`, `checksSettledAt`, `openThreads` on `PullRequestReviewSummary`), `packages/source-control-github/src/server/pullRequestBatches.graphql` (+ generated `.graphql.ts`; new `PullRequestOpenThreads` query), `gitHubPullRequestJson.ts` (`toReviewSummary`) and `GitHubPullRequestApi.ts` (thread read in `getPullRequestSummary`), `apps/server/src/orchestration-v2/PullRequestSyncReactor.ts` (`withKnownState` keeps the last thread count across a failed read), `apps/web/src/components/pullRequest/PullRequestRow.tsx` (one `LinkedReviewStatus` in the meta line), web translation catalogs. Logic lives in `packages/client-runtime/src/mtalk/workstreams.ts` (`reviewStatus`) and `apps/web/src/mtalk/workstreams/`.
- **On conflict:** keep the three optional summary fields and their GitHub reads; re-add the `LinkedReviewStatus` line if upstream rewrites the row.
- **Still works when:** `gitHubPullRequestJson.test.ts` and `workstreams.test.ts` pass, and a PR with six requested humans and only bot reviews reads "No one has started".

## Personal usage account order

- **Behavior:** Usage Limits and the thread details card share the owner's per-provider account order, saved on the usage host. Web supports drag and keyboard moves; mobile uses row menu moves. Reset clears one provider. Hub routing priority is unchanged.
- **Upstream files touched:** `packages/contracts/src/settings.ts` (setting/patch schema), `packages/contracts/src/environment.ts` and `apps/server/src/environment/ServerEnvironment.ts` (`usageAccountOrder` capability), `packages/shared/src/serverSettings.ts` and its test (whole-list replacement), web/mobile translation catalogs. Implementation stays in client-runtime and client `mtalk/usage/`.
- **On conflict:** preserve `usageAccountOrder` and its whole-list replacement, and keep all clients on the shared row sort.
- **Still works when:** a ranked blocked alice1 account precedes available dev accounts; resetting a provider preserves other providers' entries; all touched packages typecheck.

## Identity and invariants

### Strip: telemetry, Clerk, T3 Connect relay, marketing site

- **What it does:** removes analytics, Clerk sign-in, the cloud relay, the marketing site, the task
  cache and upstream's CI workflows, and upstream's `apps/mobile-nitro` trial port (it ships a
  `T3Clerk` module; mTalk's mobile app is `apps/mobile`).
- **Upstream files touched:** about 390 files deleted (`infra/relay`, `infra/task-cache`,
  `apps/marketing`, `.github/workflows`, Clerk components in `apps/web` and `apps/desktop`), plus
  the dependency lists in `package.json` files and `pnpm-workspace.yaml`, and `AGENTS.md`'s client
  lists (they name `apps/mobile-nitro` as stripped, not as a client).
- **On conflict:** the deletion always wins. `scripts/mtalk/strip.ts` re-deletes anything upstream
  re-adds. A new upstream feature that needs the relay or Clerk is not adopted; record it in
  `mtalk/HUMAN-DECISIONS.md`. `apps/server/src/cloud/hasCloudPublicConfig.ts` (upstream's lazily
  loaded split of `publicConfig.ts`) stays a `false` stub, and `publicConfig.ts` re-exports it.
  Upstream's agent-made Home Screen widgets need the stripped Nitro app: their server side stays
  behind upstream's default-off `home_widgets` flag in `packages/shared/src/FeatureFlags.ts`.
- **Still works when:** `vp run check:mtalk` passes.

### Mobile tooling uses Velo's app identity

- **What it does:** `mobile:install`, the mobile test and scenario scripts, the showcase capture and
  the `test-t3-mobile` pairing helper build, install, open and deep-link Velo's app, not upstream's.
  The display name, stable Xcode name, scheme and bundle id are spelled once, in
  `scripts/mtalk/mobile-identity.ts`.
- **Upstream files touched:** `apps/mobile/app.config.ts`, `scripts/mobile-native-client.ts`,
  `scripts/mobile-showcase.ts`, `scripts/mobile-e2e.ts`, `scripts/mobile-e2e/`,
  `scripts/mobile-behavior/device.ts`, `scripts/e2e.config.ts`, `scripts/scenarios/`,
  `.agents/skills/test-t3-mobile/`.
- **On conflict:** take upstream's change, then replace any upstream bundle id, scheme or Xcode name
  with a read from `mobile-identity.ts`.
- **Still works when:** `vp run check:mtalk` passes (rule `upstream-mobile-identity`).

### Rebrand and isolated state

- **What it does:** the app is Velo, while its bundle ID `com.markwai.mtalk`, URL scheme `mtalk://`,
  CLI `mtalk`, port `4773`, and state in `~/.mtalk` stay stable. It runs beside a real T3 Code
  install without sharing anything. Product copy is defined in `scripts/mtalk/brand.ts`.
- **Upstream files touched:** about 540 files carry small name, path or icon edits. The ones that
  matter: `apps/mobile/app.config.ts`, `apps/desktop` app identity and build scripts
  (`scripts/build-desktop-artifact.ts`), `apps/server/src/config.ts`, every `package.json` version
  (reset to `0.0.1`), and user-facing copy including translation catalogs.
- **On conflict:** take upstream's logic, keep mTalk's IDs, port and paths, and let `sync-upstream`
  auto-resolve conflicts whose only fork change is branding. For other files run
  `vp run brand:apply -- <paths>` after taking upstream's copy. Protected wire IDs, `~/.t3`, the
  `migrate:t3` command, and references to a separate T3 Code install stay unchanged.
  Reachable copy also never says "T3 home", "T3 team" or "T3 Connect"; Connect-only screens stay
  unmounted (cloud is disabled), and Labs hides Guest links, which need a Connect hostname. Remote
  device hosts keep their files in `$HOME/.mtalk/device`, never `$HOME/.t3/device` (a host set up
  before 2026-12-08 re-provisions once; stop any old hub left under `~/.t3/device/hosts` by hand). Upstream tests
  that assert the old brand, `~/.t3`, the `t3` CLI or a stripped feature are rewritten to assert
  mTalk's behavior (2026-12-08), so a failing test means a real regression.
  Dev tooling (`scripts/dev-runner.ts`, `apps/server/scripts/migrate-dev-db.ts`) defaults to
  `~/.mtalk`, seeds from `~/.mtalk/userdata`, drops an inherited `MTALK_HOME`, and refuses to run
  against either live home (`~/.mtalk` or `~/.t3`). The dev runner's
  default home and automatic seed source also use `~/.mtalk`; its live-home guard keeps an
  explicit `~/.mtalk` selection on the isolated dev database. Obsolete workflow-only helpers
  and tests are removed by `strip.ts` alongside their workflows.
  `DesktopHomeOwner.homeOwnedMessage(owner, baseDir)` and `unknownHomeOwnerMessage` keep upstream's
  signatures but mTalk's short copy, which names no upstream `t3` commands (so no `--base-dir` path).
  Desktop's custom frontend (View → Use Custom Frontend…) keeps its Vite plugin keys in
  `~/.mtalk/frontend-keys` (`apps/web/vite/desktopFrontend.ts`), and its trust page
  (`apps/desktop/src/window/DesktopFrontendPages.ts`, `DesktopFrontendPicker.ts`) has no T3 Tools
  liability line and links its guide to mTalk's `docs/user/custom-frontends.md`.
- **Still works when:** `vp run check:mtalk` passes (its `upstream-brand` rule fails on any
  "T3 Code" in product source or translation catalogs, `upstream-device-path` on `.t3/device`, and
  `upstream-home-path` on `homedir(), ".t3"` outside dev scripts)
  and no new `~/.t3`, `t3code://` or `3773` appears in the merge diff outside vendored references.

### SSH setup never installs upstream's CLI

- **What it does:** when neither `mtalk` nor an installed mTalk runtime is on an SSH host, setup
  stops and tells the user to install mTalk there, instead of downloading upstream T3 Code's release archive into
  `~/.mtalk/runtime`. An explicitly configured mirror (`T3CODE_RELEASE_BASE_URL`) still installs
  from that mirror. Startup-recovery links point at mTalk's releases.
- **Upstream files touched:** `packages/ssh/src/tunnel.ts` (remote runner script),
  `apps/desktop/src/app/DesktopStartupRecovery.ts`.
- **On conflict:** take upstream's runner script, then keep the archive download behind the
  configured-mirror check.
- **Still works when:** `packages/ssh/src/tunnel.test.ts` passes (default fails without a download;
  an installed runtime still starts without a mirror; a mirror installs).

### Velo.app is the CLI, the updater and the background service

- **What it does:** `mtalk update [tag] [--yes] [--allow-downgrade]` replaces
  `/Applications/Velo.app` from `markwai/mTalk` releases (checksum-verified, the same updater as
  Settings → General) and never contacts `pingdotgg/t3code`. A legacy `/Applications/mTalk.app`
  is moved into the new location before the swap and removed after a successful update. It refuses
  off a Mac with Velo in /Applications, needs `--yes` without a terminal, refuses downgrades without
  the flag, waits for the swap and reports its real result (durable log: `~/.mtalk/userdata/logs/mtalk-update.log`,
  size-trimmed across runs and readable over `mtalk.update.log` with `diagnostics:read`). The app
  swap (one block, `APP_SWAP_SCRIPT`, shared word for word by the in-app updater, `vp run update:mac`
  and the `curl | sh` installer) quits only the app's own window process (waiting up to 20s and for
  LaunchServices to clear the old PID before swapping), renames the old bundle aside and puts it
  back on failure, restarts an installed `com.markwai.mtalk.service`, verifies a new PID starts on
  reopen (retrying up to four times when the desktop session is visible, or doing a single unverified
  `open -a` when `MTALK_ALLOW_NO_DESKTOP_SESSION=1`), and refuses from a shell that can't see the
  desktop session (SSH) unless `MTALK_ALLOW_NO_DESKTOP_SESSION=1`. The
  CLI reopens the app only if it was open; the installers reopen unless `MTALK_RELAUNCH=0`.
  Upstream CLI archive installs (`ensurePinnedRuntimeInstalled`) refuse without an explicit
  `T3CODE_RELEASE_BASE_URL` mirror. On macOS, `mtalk service install` instead atomically refreshes a
  small app-bundle shim, with no archive download, and restarts a current service only if the shim
  changed. The app attaches to a service that owns this home, starts an installed service only
  while the ownership lock is free, and waits up to 35 seconds. After a failed attach, the app
  starts its own backend if the home is free; while the service holds the lock, Retry/Quit shows
  the service log path. New installs run upstream's fixed launcher copy of the shim
  (`runtime/launcher/t3`). A plist from before the 2026-12-16 sync runs `runtime/versions/0.0.1/t3`
  and stays current; it moves to the launcher only when a shim change restarts the service anyway.
  Other servers keep the existing ownership dialog and SSH reclaim path.
  Every attach replaces only the previous local service-attach session; Sharing & access explains how to
  configure the service and disables desktop exposure controls. Both app update entry points warn
  that updates interrupt running turns and terminals. Quitting the GUI leaves service
  turns running; agents use the server's headless browser while attached.
- **Upstream files touched:** `apps/server/src/binCli.ts` (its lazy subcommand list loads the fork
  `update` command instead of `cli/update.ts`, which stays for its imported helpers, and adds the
  fork's `settings`, `docs`, `tunnel` and `profile` entries; each entry's description must equal the
  module's own, which `binCli.test.ts` checks), `cli/serverFlags.ts` (`--base-dir` copy), `cloud/pinnedRuntime.ts` (mirror guard),
  `cloud/bootService.ts` and `cloud/bootService.test.ts` (runtime hook, copy, pre-launcher plist),
  `serverOwnership.ts` (copy; the ownership check accepts a service at the fork's own `0.0.1`,
  which upstream's "0.1.0 or later" rule refuses), `serverRuntimeState.test.ts`, `cli/service.ts`
  and `cli/service.test.ts` (refresh the macOS shim on explicit install), `apps/desktop/src/app/DesktopApp.ts`,
  `backend/DesktopHomeOwner.ts` and `backend/DesktopHomeOwner.test.ts`, `backend/DesktopBackendPool.ts` (copy), `backend/DesktopLocalEnvironmentAuth.ts`, `ipc/methods/window.ts`,
  `main.ts`, desktop translations, `apps/web/src/components/settings/ConnectionsSettings.tsx`,
  web translations, `packages/contracts/src/ipc.ts`, `knip.jsonc`. Fork-only:
  `src/mtalk/remote/updateCommand.ts`, `mtalk/service/appRuntime.ts`,
  `apps/desktop/src/mtalk/DesktopServiceAttach.ts` (and its routing test), `MtalkUpdateService.ts`, `scripts/update-mtalk-mac.sh`,
  `scripts/mtalk/install-mac-release.sh`.
- **On conflict:** keep `update` pointing at the fork command and the mirror guard ahead of any
  download or cache check. Never fall back to upstream releases or kill mTalk processes by
  pattern (that matches every `mtalk` CLI run and the service). Leave `repointLaunchers` alone
  while `cloud/selfUpdate.ts` stays stubbed. Keep the runtime hook and the attach branch ahead
  of home-owner refusal. The shim must retain the `t3` filename expected by `serviceLauncher.ts`.
  A layout change alone must never boot out a running service: keep `runsVersionedRuntime` in
  `bootService.ts` status and install.
  Watch upstream #17586 and #50024; do not restore their upstream archive installs.
- **Still works when:** `appSwapScript.test.ts` (swap, rollback, reopen, SSH refusal, scripts in
  sync), the update decisions in `MtalkUpdateService.test.ts`, and the no-mirror row in
  `pinnedRuntime.test.ts` pass, along with the no-HTTP app-shim install and the pre-launcher
  plist case in `bootService.test.ts`, the "lock-aware stable services" case in
  `serverRuntimeState.test.ts`, and the decision table in `DesktopHomeOwner.test.ts`. Detached swap survival under launchd
  restart was verified with an isolated throwaway job on this Mac; an actual app swap, service
  installation, GUI attach and continuing turns still need an owner-run check.

### mTalk release and WSL guidance

- **What it does:** Manual-update download links open mTalk's GitHub releases, and WSL recovery guidance
  uses the `mtalk` commands and release page instead of upstream `t3` commands.
- **Upstream files touched:** `packages/shared/src/cliRelease.ts` and
  `apps/desktop/src/wsl/DesktopWslBackend.ts` and `apps/desktop/src/wsl/DesktopWslEnvironment.ts`.
- **On conflict:** preserve the mTalk releases URL and `mtalk` command names in user-facing
  recovery copy.
- **Still works when:** `cliRelease.test.ts` and `DesktopWslBackend.test.ts` assert the release URL
  and WSL guidance.

### Upstream compatibility version

- **What it does:** mTalk reports version `0.0.1`, but upstream's provider compatibility policies
  (withdrawn or broken agent releases) are written against T3 Code versions such as `>=0.0.42`.
  Compatibility checks use the upstream version this tree is synced to, so those safety blocks
  still apply. Every other version display stays mTalk's.
- **Upstream files touched:** `apps/server/src/provider/providerCompatibility.ts` (default version).
  Fork-only: `apps/server/src/mtalk/upstreamVersion.ts`.
- **On conflict:** keep the default pointed at `upstreamVersion.ts`. Each sync sets the constant to
  upstream's `apps/server/package.json` version.
- **Still works when:** the providerCompatibility test that applies a shipped `>=0.0.42` policy
  passes.

### Global Antigravity CLI

- **What it does:** uses the owner's `agy`/`antigravity` CLI on PATH (the same sign-in the rest of
  the Mac uses) instead of a bundled copy, and never overwrites that global install.
- **Upstream files touched:** `apps/server/src/provider/AntigravityInstallation.ts`,
  `providerInstallation.ts`, `providerMaintenanceRunner.ts`.
- **On conflict:** upstream t3code#47244 now prefers PATH `agy` with a managed fallback. Build on
  upstream's implementation, then check the intent end to end: PATH wins whenever it exists, the
  managed fallback installs only under `~/.mtalk`, and updates never touch the global CLI. Patch
  whatever upstream's version misses rather than restoring the old fork code.
- **Still works when:** the Antigravity provider shows as available in Settings → Providers using
  the PATH binary, and the installation tests pass.

### Linked environments on by default

- **What it does:** the Linked environments beta starts on, so fleet Macs can link both ways
  without a settings trip.
- **Upstream files touched:** `packages/contracts/src/settings.ts` (decoding default), and the
  tests that assumed off: `apps/server/src/mcp/McpHttpServer.test.ts`,
  `apps/server/src/orchestration-v2/ProviderSessionManager.test.ts`.
- **On conflict:** take upstream's schema and keep the default `true`; keep the two tests asserting
  the toggle in the direction they now exercise.
- **Still works when:** a fresh settings decode has `linkedEnvironmentsEnabled: true`.

## Fleet and remote access

### Pick the machine in the composer, and move a started thread

- **What it does:** a machine chip sits beside the model picker on web, desktop and mobile. Before
  the first message it picks where the thread runs; after that, picking another machine moves the
  thread there over a peer link, carrying the unsent message (it waits in a queued card until the
  move lands, and a queued move never declines an approval it can't redirect).
- **Upstream files touched:** `apps/web/src/components/{ChatView,BranchToolbar,BranchToolbarEnvironmentSelector}.tsx`,
  `chat/{ChatComposer,ComposerControlsBar,ThreadDetailsPanel,TimelineWorkEntryRow}.tsx`,
  `chat/useComposerSend.ts`, `composerDraftStore.ts`, `state/{session,peerLinks,entities}.ts`;
  `apps/mobile/src/features/threads/{ThreadDetailScreen,ThreadRouteScreen,ThreadComposer}.tsx`,
  `state/{session,peerLinks,threadHandoff}.ts`; `apps/server/src/peer/{PeerLinks,handoff/ThreadHandoff}.ts`,
  `orchestration-v2/{ProjectionStore,Orchestrator,ThreadImportService}.ts`, `ws.ts`;
  `chat/{ThreadHandoffBanner,TimelineSystemDivider}.tsx`, `BranchToolbar.logic.ts`; mobile
  `ComposerToolbar`, `ComposerSurface`, `NewTaskDraftScreen`, `ThreadHandoffCard`, `thread-work-log`,
  `use-thread-composer-state`, `use-composer-drafts`; `apps/server/src/mcp/toolkits/project/{tools,handlers}.ts`,
  `orchestration-v2/importedHistory.ts`; `packages/contracts/src/{environment,orchestrationV2,rpc,peerLink,orchestratorMcp}.ts`
  (`moveWithMessage`, `unlessLinked`/`alreadyLinked`, `OrchestratorMcpThreadImportMessage`);
  `client-runtime/src/{linkRequest,state/threadWorkflows}.ts`; `shared/src/{hostClassification,model}.ts`.
  Fork-only: `useComposerMachinePick`, `MachinePickRows`, `QueuedMoveMessage`, `ResendMovedMessage`,
  `restoreMoveMessage.ts`, `ThreadMachinePickSheet.tsx`, `sent-composer-draft.ts`,
  `client-runtime/src/machinePick.ts`.
- **On conflict:** take upstream's handoff and peer-link code (it keeps evolving: tracked-folder
  packaging, managed-policy denial), then re-apply the move-with-message path and the per-peer lock.
- **Still works when:** `ChatView.machinePick.browser.test.tsx`, `client-runtime/src/machinePick.test.ts`,
  `ThreadHandoff.test.ts` and mobile `thread-task-permissions.test.ts` pass, and a started thread's
  composer shows the machine chip beside the model picker.

### Antigravity silent-command watchdog

- **What it does:** an Antigravity tool command that never prints and never exits no longer holds
  the turn open forever; it is ended after a quiet period, without touching other holds or host
  sleep. Upstream's `postSettleCommandHold` (#40858) is the base; the fork adds `lastHeardAt` and
  `commandHoldSpent` in `promptInactivityPaused`. The same commit also links Antigravity's
  `config/AGENTS.md` among its user config files.
- **Upstream files touched:** `packages/provider-acp/src/server/adapter.ts`,
  `apps/server/src/orchestration-v2/Adapters/AntigravityAdapter.ts`,
  `apps/server/src/provider/antigravityAuthSupport.ts`.
- **On conflict:** take upstream's ACP adapter, then re-apply `lastHeardAt` / `commandHoldSpent`; keep
  `["config", "AGENTS.md"]` in `antigravityUserConfigFiles`.
- **Still works when:** the "silent command" and "command hold" cases in `AcpAdapter.test.ts` pass.

### GitHub Fleet, Cloudflare Tunnel and peer links

- **What it does:** sign in with GitHub once, and each Mac publishes its address to a private config
  repo. Other Macs and iOS devices list the fleet and connect with one click, over a personal
  Cloudflare Tunnel.
- **Upstream files touched:**
  - Server registration: `apps/server/src/server.ts`, `ws.ts`, `binCli.ts`, `cli/pair.ts`,
    `auth/RpcAuthorization.ts`, `observability/RpcInstrumentation.ts`.
  - Contracts: `packages/contracts/src/rpc.ts`, `clientRpcPermissions.ts`, `index.ts`.
  - Web: `apps/web/src/routes/_chat.settings.connections.tsx`,
    `components/settings/ConnectionsSettings.tsx` (accepts `children`),
    `components/settings/AddEnvironmentDialog.tsx`.
  - Mobile: `apps/mobile/src/features/connection/ConnectionsNewRouteScreen.tsx`.
  - Fork-only: `apps/server/src/mtalk/remote/`, `apps/web/src/mtalk/`, `apps/mobile/src/mtalk/`,
    `packages/shared/src/mtalk/`, `packages/contracts/src/mtalk/`.
- **On conflict:** take upstream's version of each file and re-add the mTalk registration lines
  (RPC group, layer, route, panel). The fleet panels must stay inside the Environments page's
  scroll container.
- **Still works when:** Settings → Environments shows the fleet list under the local environment
  with no overlap, and Connect on another Mac pairs.

### Fleet search and repo catalog

- **What it does:** searches threads across every Mac, lists the repos each Mac has, and clones one
  on demand. One Mac, the search host named in `search-host.json` in `mtalk-config`, mirrors every
  other fleet Mac's feed with a read-only feed token from the GitHub-verified exchange, so its hits
  survive those Macs sleeping; other Macs index only themselves and keep any mirror until a sync has
  read `search-host.json` from the current config repo. Credentials go only to an address whose
  `/.well-known/t3/environment` names the expected Mac, never follow a redirect, and are never sent
  automatically over plain-http LAN. A Mac too old for the `feed` purpose is pulled over an
  existing peer link. Feed tokens end on sign-out, owner change and "revoke all others". Web
  (command palette, sidebar search) and mobile ask the search host and their own Mac and merge the
  hits, and say when the host is offline, how far back its mirror reaches, and whether a hit's Mac
  is asleep, reconnecting or not connected here. Agents reach it through the `mtalk_fleet_*` MCP
  tools; on a Mac that is not the search host, `mtalk_fleet_search` and `mtalk_fleet_repos` ask the
  host over the read-only `/api/mtalk/fleet/{search,repos}` routes and merge its answer with local
  rows, falling back to local rows when it is away.
- **Upstream files touched:** the same server and contract registration files as above, plus
  `apps/server/src/mcp/McpHttpServer.ts`, `apps/web/src/components/CommandPalette.tsx`,
  `apps/web/src/components/Sidebar.tsx` (fleet results under thread search),
  `apps/mobile/src/features/home/HomeScreen.tsx` (fleet search, with the selected Mac),
  `apps/mobile/vite.config.ts` (fleet test registration), and the web and mobile
  `src/i18n/translations/*.json` catalogs. Search host hooks: `apps/server/src/server.ts`
  (FleetService is built on FleetProfileService), `ws.ts` (set/clear handlers and the
  `mtalkSearchHost` config default), `packages/contracts/src/server.ts` (optional `mtalkSearchHost`
  config and settings-event field), `rpc.ts`, `clientRpcPermissions.ts`,
  `observability/RpcInstrumentation.ts`, and
  `packages/client-runtime/src/state/serverConfigProjection.ts` (apply search host updates).
  Fork-only: `apps/server/src/mtalk/fleet/`, `apps/server/src/mtalk/remote/feedTokens.ts`,
  `packages/client-runtime/src/mtalk/fleet.ts`, `apps/web/src/mtalk/FleetSearchHostSection.tsx`,
  `apps/web/src/mtalk/useFleetSearch.ts`, `apps/web/src/mtalk/FleetSidebarResults.tsx`,
  `apps/mobile/src/mtalk/FleetSearchHost.tsx`.
- **On conflict:** take upstream and re-add the registration lines, the command palette entry, the
  sidebar's `FleetSidebarResults` line, the `mtalkSearchHost` lines beside the usage host ones, and
  regenerate the catalogs with `vp run i18n:generate`.
- **Still works when:** Settings → Environments shows the search host, and with that Mac connected
  the command palette and sidebar search return a thread from another, asleep Mac; an agent on a
  Mac that is not the host gets the same hit from `mtalk_fleet_search`.

### App updates from GitHub Releases

- **What it does:** Update everything lists connected Macs and provider CLIs, updates providers
  first, remote apps next, and this Mac last. It warns about interrupted turns and terminals,
  verifies the installed release after reconnect, and skips this Mac if any earlier step failed.
  Locally built Macs are eligible too. Settings → General updates this Mac alone. One updater
  runs in this window; results are not saved across this Mac’s restart.
- **Upstream files touched:** `apps/web/src/components/sidebar/SidebarChrome.tsx`,
  `useUpdateEverything.ts`, `updateEverything.logic.ts`, `UpdateEverythingDialog.tsx`, web
  translations, `updateEverythingRun.tsx`, `SidebarUpdatePill.browser.test.tsx`,
  `docs/user/updating.md`; existing Settings/server registration files above.
  Fork-only: `useMtalkAppUpdates.ts`, app update logic/runtime and tests under web `mtalk/`,
  `RemoteFleetPanel.tsx`, `MtalkUpdateService.ts`, release scripts.
- **On conflict:** preserve the small app-target/row hooks and primary-last runner. App tags must
  never enter upstream server semver, retry, or handoff persistence paths. Do not restore the
  footer pill or fleet update buttons. Keep Settings → General. Never restore upstream's updater:
  `cloud/selfUpdate.ts`, `desktopUpdate/DesktopAppUpdate.ts`, and `ElectronUpdater.ts` stay stubbed;
  the server-side fork updater is unchanged.
- **Still works when:** in either a browser or desktop app, Update everything lists each connected
  Mac's release tag and restart warning, updates providers and remote Macs before this Mac, and
  reports rollbacks and provider failures in one final toast. A `local-<sha>` build is an ordinary
  target; an up-to-date Mac adds no skipped row. A lost apply reply fails with a reminder to check
  that Mac, rather than waiting for an unconfirmed restart.

## Interface

### Working shelf on top

- **What it does:** the Working section sits above everything else in the web/desktop sidebar and
  the mobile thread list, inside a subtle tray with a divider.
- **Upstream files touched:** `apps/web/src/components/Sidebar.tsx`, `Sidebar.logic.ts`,
  `Sidebar.drag.ts`, `sidebar/SidebarThreadRow.tsx`; `apps/mobile/src/features/threads/threadList.ts`,
  `useThreadList.ts`, `thread-list-items.tsx`, `ThreadNavigationSidebar.tsx`,
  `apps/mobile/src/features/home/HomeScreen.tsx`.
- **On conflict:** this is the feature most likely to conflict, because upstream edits the sidebar
  often. Take upstream's change, then re-apply the ordering and tray. If upstream reworks shelves so
  the edit no longer maps, stop and ask.
- **Still works when:** with one running thread, Working is the first section on web and on mobile.

### Mobile thread row: project name and Rename

- **What it does:** the mobile thread row shows the project name at the start of its bottom line by
  default, and long-press offers Rename in the main menu (Copy thread ID moves under More).
- **Upstream files touched:** `packages/client-runtime/src/threadRowLayout.ts`
  (`MOBILE_DEFAULT_STORED_LAYOUT`). Since the 2026-12-16 sync, upstream's own menu
  (`apps/mobile/src/features/threads/thread-list-items.tsx`) puts Rename in the main menu and Copy
  thread ID under More, so the fork no longer edits the menu.
- **On conflict:** take upstream and re-apply the layout default. If upstream moves Rename or Copy
  thread ID again, put them back.
- **Still works when:** `apps/mobile/src/features/threads/threadList.test.ts` and
  `threadRowLayout.test.ts` pass.

### iOS multiple windows

- **What it does:** several windows on iPad and the unfolded iPhone, "Open in New Window" on a
  thread, and each window restores its own route. Built on upstream PR t3code#35363, which is not
  merged upstream. See `docs/mtalk/ios-multi-window/`.
- **Upstream files touched:** `apps/mobile/app.config.ts`, `src/App.tsx`,
  `modules/t3-native-controls/ios/*`, `features/layout/**`, `features/connection/ConnectDeviceApprovalCoordinator.tsx`,
  `features/keyboard/CommandPalette.tsx`, `features/threads/thread-list-items.tsx`,
  `lib/rootNavigation.ts`, `state/thread-order.ts`, and a dozen more under `apps/mobile/src`.
- **On conflict:** if upstream has merged #35363 or a successor, prefer upstream's version and keep
  only mTalk's additions (open thread in new window, per-window restore). Otherwise take upstream's
  change and re-apply the fork's. Upstream reverted the iOS Chats tab reopening the last chat
  (t3code#56544) in the 2026-12-16 sync, so the per-window reading-position restore went with it.
- **Still works when:** on an iPad build, a second window opens from a thread's long-press menu and
  both windows restore after relaunch.

### Shared inline terminal

- **What it does:** one `InlineTerminal` component used by provider sign-in and settings flows.
- **Upstream files touched:** provider settings components under `apps/web/src/components`.
- **On conflict:** take upstream; re-point to `InlineTerminal` only where it is a drop-in.
- **Still works when:** a provider's sign-in terminal opens in Settings → Providers.

### Per-thread chat width

- **What it does:** a chat-width slider in Settings → Appearance plus a per-thread override in the
  thread details panel.
- **Upstream files touched:** `packages/contracts/src/settings.ts` and `settings.test.ts`,
  `apps/web/src/appInit.tsx`, `components/chat/ChatCanvas.tsx`, `ThreadDetailsPanel.tsx`,
  `threadDetailsItems.ts` and its test, `components/settings/AppearanceSettingsPanel.tsx`,
  `SettingsPanels.tsx`, `settingsSearch.ts`, `apps/web/src/index.css`, web translation catalogs.
- **On conflict:** take upstream and re-add the setting, the slider, the details item and the CSS
  variable. If upstream adds its own width control, build on it and keep the per-thread override.
- **Still works when:** `threadDetailsItems.test.ts` and `settings.test.ts` pass and changing the
  slider widens the chat column.

### Mobile model picker: options first

- **What it does:** reasoning and other model options lead the mobile model sheet and collapse like
  provider sections; they step aside during search.
- **Upstream files touched:** `apps/mobile/src/features/threads/ThreadSettingsSheet.tsx`.
- **On conflict:** take upstream and re-apply the ordering and collapse.
- **Still works when:** the model sheet opens with options above the catalog.

### On-device Parakeet dictation (iOS) and an always-present mic

- **What it does:** Settings → Voice offers Apple Speech or an on-device Parakeet v3 model
  (download, cancel, resume, remove). The mic stays visible in the composer, issue comments,
  scheduled-task prompts and the floating control, and explains why it can't start before the
  microphone prompt. See `docs/mtalk/ios-parakeet-dictation/`.
- **Upstream files touched:** `apps/mobile/app.config.ts`, `apps/mobile/package.json`,
  `apps/mobile/modules/t3-voice-transcription/**`, `apps/mobile/scripts/parakeet-harness.mts`,
  `apps/mobile/src/features/voice-input/**`, `features/settings/DeviceVoiceMethodSection.tsx`,
  `SettingsVoiceRouteScreen.tsx`, `components/ScheduledTaskPromptField.tsx`,
  `features/issues/IssueCommentComposer.tsx`, `features/threads/ThreadComposer.tsx`,
  `src/native/parakeet*.ts`, `voiceTranscription.ios.ts`, `persistence/mobile-preferences.ts`,
  `packages/client-runtime/src/voice-input/controller.ts` and its test, mobile catalogs.
- **On conflict:** take upstream's voice-input changes and re-apply the engine choice, the
  always-present mic and the pre-prompt explanations. If upstream deletes a test the fork extended,
  keep the fork's assertions in a surviving test file.
- **Still works when:** `parakeet.ios.test.ts`, `voiceTranscriberResolution.test.ts` and the
  client-runtime voice controller tests pass.

### "No project" works on every connected machine

- **What it does:** the server picks a scratch root outside every Git work tree (mTalk home, a
  per-user data folder, then a private per-user system folder on macOS) instead of turning No
  project off; clients offer No project on every connected machine.
- **Upstream files touched:** `apps/server/src/project/ManagedProjectFolders.ts`,
  `storageCleanup.ts`, `workspace/restoreMissingWorktree.ts`, `orchestration-v2/runtimeLayer.ts`,
  `ws.ts`; `apps/web/src/hooks/useScratchProject.ts`, `useLogicalProjectEnvironments.ts`,
  `useStartTriage.ts`, `components/chat/DraftHeroHeadline.tsx`;
  `apps/mobile/src/features/prompt-links/*`, `features/threads/NewTaskRouteScreen.tsx`,
  `new-task-flow-provider.tsx`, `new-task-project-selection.ts`;
  `packages/client-runtime/src/state/projectCommands.ts`; tests beside each; web catalogs.
- **On conflict:** take upstream and re-apply root selection and the every-machine listing.
  Upstream's server Git stops repository discovery at the mTalk home (`GIT_CEILING_DIRECTORIES`,
  t3code#57346), so the root probe also checks the home itself for candidates under it; agents'
  own Git does not get that ceiling and would still find a repository around the home.
- **Still works when:** `ManagedProjectFolders.test.ts`, `useScratchProject.test.ts`,
  `projectCommands.test.ts` and the prompt-link tests pass.

### Manage usage-hub accounts from mTalk

- **What it does:** Usage sources → Accounts beside a CLIProxyAPI hub adds Claude or Codex accounts,
  signs them in again, turns them off or on, removes them and clears cooldowns, on web and mobile.
  A hub that refuses the management key is not asked again until its source is edited. See
  `docs/mtalk/hub-accounts/README.md`.
- **Upstream files touched:** `apps/server/src/usage/UsageLimitSources.ts` (account methods, and the
  settings watcher clears a hub's refused key when its source config changes),
  `usage/cliproxyApi.ts` (`management()`: refused-key cache, per-hub lock, `x-cpa-version`,
  `safeHubAccountError`), `packages/contracts/src/{rpc,clientRpcPermissions}.ts`,
  `apps/server/src/{ws,auth/RpcAuthorization,observability/RpcInstrumentation}.ts`,
  `apps/web/src/components/settings/UsageProviderSettings.tsx`, mobile `Stack.tsx`.
- **On conflict:** take upstream's watcher and HTTP code, then re-apply `management()`'s cache, lock
  and error mapping and the clear-on-edit hook.
- **Still works when:** `cliproxyApi.test.ts` and the "editing a hub source clears its refused
  management key" case in `UsageLimitSources.test.ts` pass.

### Limited threads auto-resume while a hub pool cools down

- **What it does:** a CLIProxyAPI hub's 503 `auth_unavailable` counts as a usage limit, and a reset
  time is filled from spent windows, the hub's per-account cooldowns, then (only with Auto-resume
  on) a growing 5/15/30/60-minute backoff, so Auto-resume and Snooze arm.
- **Upstream files touched:** `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts`,
  `ProviderEventIngestor.ts`, `apps/server/src/usage/UsageLimitSources.ts`, `cliproxyApi.ts`,
  `packages/shared/src/usageLimits.ts`, and their tests.
- **On conflict:** take upstream's adapter and ingestor, then re-apply the 503 classification and
  reset-time fill.
- **Still works when:** the ingestor, cliproxyApi and UsageLimitSources tests pass.

### Overnight retries after provider overloads

- **What it does:** an opt-in, per-machine setting retries a turn that ended on a provider overload,
  only inside a local-time window (default 22:00–07:00), up to five attempts. Retry now and Cancel
  stay available; a new message, Stop, archive, settling or a pending approval cancels the retry.
  Design: `docs/mtalk/provider-overload-recovery/`.
- **Upstream files touched:** `apps/server/src/orchestration-v2/{Orchestrator,ProjectionStore,ProviderEventIngestor,UsageLimitRecoveryWorker}.ts`,
  `Adapters/{ClaudeAdapter,CodexAdapter}.ts`, `persistence/Migrations.ts`, `storageCleanup.ts`,
  `packages/contracts/src/orchestrationV2.ts`, client-runtime thread state, web `ChatView.tsx`,
  `SettingsPanels.tsx`, `SidebarThreadRow.tsx`, mobile `UsageLimitRecoveryCard.tsx`,
  `ThreadSettingsSections.tsx`, and translations. Fork-only: `ProviderOverloadRecovery.ts`,
  `chat/ProviderOverloadRecoveryBanner.tsx`.
- **On conflict:** its index migration is `150_ProviderOverloadRecoveryIndex`. It was 134, then 148,
  until upstream claimed each id (the 2026-12-15 and 2026-12-16 syncs); `Migrations.ts` deletes a
  recorded `(134 or 148, 'ProviderOverloadRecoveryIndex')` row so upstream's migrations from that id
  run, and 150 recreates the index with `IF NOT EXISTS`. If upstream claims 150, move it to the next
  free id the same way and add the old id to the forgotten rows.
- **Still works when:** `ProviderOverloadRecovery.test.ts`, `UsageLimitRecoveryWorker.test.ts` and
  the "recorded the overload index as migration 134/148" cases in `Migrations.test.ts` pass.

### Sidebar rows: machine and workstream as icons

- **What it does:** thread rows show the machine as its icon (named on hover) by default, and a
  thread's workstream as a generated circular monogram that names the workstream on hover and links
  to it. The thread hover card lists the workstream, or None.
- **Upstream files touched:** `packages/client-runtime/src/threadRowLayout.ts`
  (`DEFAULT_STORED_LAYOUT` uses `environment:compact`), `apps/web/src/components/ProjectMonogram.tsx`
  (`round` prop), `apps/web/src/components/sidebar/SidebarThreadRow.tsx` (workstream icon and
  hover-card line), tests in `threadRowLayout.test.ts` and `Sidebar.browser.test.tsx`, and the three
  "Workstream:" strings in `apps/web/src/i18n/translations/*.json` (regenerate on conflict).
- **Fork-only implementation:** `apps/web/src/mtalk/workstreams/RowLabel.tsx`.
- **On conflict:** take upstream, then keep `environment:compact` in `DEFAULT_STORED_LAYOUT`, the
  `round` prop, and the `workstreamName` wiring in `SidebarThreadRow.tsx`.
- **Still works when:** `threadRowLayout.test.ts` and the "workstream as a linked icon" test in
  `Sidebar.browser.test.tsx` pass.

## Tooling (fork-only, no upstream conflicts expected)

- `vp run update:mac`, `vp run update:ios`, `vp run release:mac`: build, sign, install and publish.
- `vp run migrate:t3`: read-only import of live threads from `~/.t3`.
- `vp run check:mtalk`, `vp run sync:upstream`: invariant guard and merge runner.
- `.github/workflows/mtalk-ci.yml`: the fork's own CI, kept when upstream workflows are stripped.

### Full usage rows and local source discovery

- **What it does:** Usage → Limits shows Claude and Codex hub status, request counts, priority order,
  credits and complete provider error messages. Row limits reuse main readings; unreadable accounts
  fall back to account-level hub headers and their observed time, showing windows past their reset at 0%. Reading age advances on the
  shared minute clock; the existing hidden-provider filter also applies to own-agy sources. Web, desktop and mobile can add
  detected loopback hubs without exposing their keys. Mobile adds manual sources and removal.
  Each Mac can opt into reading the owner's existing agy sign-in for Gemini limits, including
  keychain-backed sign-ins. Discovery requires both management scopes and fingerprints a listener
  and verifies same-user listener ownership before sending a fleet-convention key; accepted keys
  are tried last on subsequent ports so hubs can share one key. Ownership probes allow 10 seconds
  inside a 12-second wrapper and distinguish unverifiable or other-user ownership from an absent hub;
  HTTP probes allow 3 seconds, and macOS checks each listener address. Mobile waits for settings before scanning;
  mutations lock only their own controls. Default fingerprint and ownership checks run concurrently;
  key attempts run in scan order within each call, so accepted keys are tried last. Calls do not
  block one another behind a server-wide lock.
  The fleet panel includes this Mac, shows connection and sources from this device, and lets access
  managers choose or clear one usage host. Mobile also exposes the fleet under Connections, with
  connected Macs available without GitHub sign-in on the phone. Host choices live separately in
  `usage-host.json`, sync every five minutes, and travel on the existing config stream. Conflicting
  writes retry once. Limits and the widget use the newest host choice, fall back with a reason if it
  is disconnected or has no readable hub account, and preserve direct-sign-in precedence. A manual
  Usage environment selection behaves as if no host were set, including retained offline readings.
  Retained host choices survive disconnects; badges, Limits and the widget use the same enabled Macs.
  With no Mac connected, retained host readings stay selected when readable, otherwise fallback uses
  retained readings from other Macs. As soon as any Mac connects, fallback requires live connections.
  Filtered own-agy sources remain as empty markers so private Antigravity readings stay suppressed;
  `packages/shared/src/usageLimitsCopy.ts` omits empty-source notices for those markers.
  Empty or absent source snapshots trigger unreadable fallback. Fallback notices give only the reason.
  Mobile's clear action is fleet-wide and names the current host. Both clients share a saved-device
  skip rule for Connect and Connect all, deriving saved IDs from the complete environment list and
  preserving disabled Macs. Mobile's `features/connection/ConnectionsRouteScreen.tsx` and
  `ConnectionsNewRouteScreen.tsx` pass that list without filtering it. A separate optional writable flag prevents routing saves through
  signed-out or failed-sync Macs, and web prefers its primary Mac. Config pushes suppress replayed
  initial reports and reuse equal host objects. Server sync/restart/concurrency tests cover the
  production profile service with a fake GitHub contents transport. Thread usage and polling remain local.
  Add probes once. Both clients show scan progress; scan and write failures are separate.
  Account rows are compact, with a disclosure only for the full error. Hub per-model header readings
  are not carried or displayed, and undated headers emit no windows. Ownership notices remain keyed
  by port across scans and Look actions. Codex workspace ids stay attached to account states and rows,
  using the same identity resolver as the pooled view. Only rows sharing a driver and email get a
  short workspace id. Only when that is absent, the fallback auth-file label strips the provider
  prefix, email and .json suffix; other rows get no extra label. Row names reuse the pooled file-name
  helper. Android scan progress uses a polite live region; iOS queues an explicit VoiceOver
  announcement on scan start. Web keeps its status region mounted and updates only its text.
- **Upstream files touched:**
  - Contracts: `packages/contracts/src/providerUsageLimits.ts` (optional sibling account states),
    `settings.ts` (default-off agy setting and scopes), `server.ts` (detection capability),
    `rpc.ts`, `clientRpcPermissions.ts`, `index.ts` (RPC registration and authorization).
  - Reader and registration: `apps/server/src/usage/cliproxyApi.ts`, `cliproxyApi.test.ts`,
    `UsageLimitSources.ts`, `apps/server/src/ws.ts`,
    `apps/server/src/observability/RpcInstrumentation.ts` (method classification).
  - Antigravity: `apps/server/src/provider/antigravityUsageLimits.ts` (optional own-HOME input).
    The fork-only source reader polls independently of whether the agent provider is enabled.
  - Shared merge: `packages/shared/src/usageLimits.ts`, `usageLimitsCopy.ts` (one own-agy reading
    per Mac, suppressing its private provider reading while the switch is on; account-state rows
    suppress empty-source and unread-provider notices even when all readings are disabled or filtered).
    `usageLimits.ts` also exposes its existing identity resolver and preserves workspace metadata on
    derived accounts for the detailed rows; merge keys and limit windows are unchanged. Its existing
    `hubAccountName` helper is also exported for consistent file-name display in detailed rows.
  - Package exports: `packages/client-runtime/package.json`, `packages/shared/package.json`
    (shared URL normalization and hub reading keys).
  - Development state: `.gitignore` keeps `.mtalk/` beside the existing `.t3` exclusion.
  - Web: `apps/web/src/components/settings/UsageProviderSettings.tsx`,
    `AddUsageLimitSourceDialog.logic.ts`, `components/usage/UsageLimits.tsx`,
    `UsageLimitsPooled.tsx`, `apps/web/src/i18n/translations/*.json`.
  - Mobile: `apps/mobile/src/features/settings/SettingsProviderAccountsRouteScreen.tsx`,
    `features/usage/UsageLimitsPooled.tsx`, `UsageLimitsSection.tsx`,
    `apps/mobile/src/i18n/translations/*.json`. `UsageLimitsSection.tsx` also groups window
    accessibility text with reset information and the explicit pace verdict, and wraps narrow-screen
    captions. `apps/mobile/src/components/ui/Button.tsx` forwards caller accessibility state so
    content-labelled disclosures expose their expanded state.
  - Usage host hooks: `packages/contracts/src/server.ts` (optional config and settings-event field),
    `rpc.ts`, `clientRpcPermissions.ts`, `index.ts` (host set/clear RPCs and access scope);
    `apps/server/src/ws.ts` and `observability/RpcInstrumentation.ts` (thin handlers and config stream);
    `packages/client-runtime/src/state/serverConfigProjection.ts` (apply optional host updates);
    `packages/shared/src/usageLimits.ts` and `package.json` (host selection in the shared merge and
    its fork-only export); `apps/web/src/components/usage/UsageLimits.tsx` and
    `apps/mobile/src/features/usage/UsageLimitsPooled.tsx` (manual override and host notice);
    `apps/mobile/src/features/connection/ConnectionsRouteScreen.tsx` (fleet panel mount);
    `apps/mobile/src/widgets/subscriptionUsageSnapshot.test.ts` (widget host and fallback proof).
    Both apps' `src/i18n/translations/*.json` carry the fleet controls and host/fallback copy.
  - Fork-only implementations and tests: `*/src/mtalk/usage/`, the existing fleet panels,
    `FleetProfileService.ts`, and `packages/shared/src/mtalk/githubApp.ts` (reuse file transport).
- **On conflict:** keep upstream's readings, merge and thread usage behavior. On Limits, keep the
  account cards and text totals for Claude/Codex/Gemini; keep pooled segment cards for other providers.
  Reapply only the optional account-state field and display mounts, detection RPC and default-off agy
  hooks. Detection takes a port only and reads fixed server-side key locations; never add a
  client-supplied key-file path or expose a discovered key in responses. Keep the host file separate
  from owner metadata; keep host filtering out of polling and thread-local consumers. Older servers
  and clients omit or ignore the optional host field.
- **Still works when:** the fork's usage tests pass, off/error states leave shared readings and
  pooling calculations unchanged while off cards show no bars or reset controls,
  adding/removing a detected hub works on both clients, and switching agy off
  restores the instance's private sign-in. Host merge, file-conflict, access-scope and widget tests pass.

### Limits account cards and build identity (Outcome D)

- **What it does:** Limits groups Claude, Codex and Gemini into text totals and full-email account
  cards with remaining-quota bars, pace, reset times and reset-credit confirmation. Off accounts
  never expose bars or credits. JSON hub errors show the inner human message and keep raw text in
  Full error. About identifies mobile and Mac builds; the Mac’s authorized-client list records a
  phone’s last connected version/commit without resetting the session’s connection start time.
- **Upstream files touched:**
  - `apps/web/src/components/usage/UsageLimitsPooled.tsx` and
    `apps/mobile/src/features/usage/UsageLimitsPooled.tsx`: filter only the three redesigned
    providers out of segment-card rendering and mount the card view with its remaining-quota note.
    `apps/web/src/components/usage/UsageLimitsPooled.browser.test.tsx` covers off-account guards,
    reset confirmation, remaining-quota copy, pace accessibility and other providers’ popovers.
  - `apps/server/src/auth/SessionStore.ts`, `persistence/AuthSessions.ts`, `ws.ts` and their
    `SessionStore.test.ts`/`ws.test.ts` tests: persist authenticated clientAppVersion in the existing
    session column, update the version on every connect, and update last_connected_at only when
    the session was disconnected. SessionStore owns the shared version-length limit.
  - `packages/contracts/src/auth.ts` and `server.ts`: optional client appVersion and local About
    build stamp. Older clients/servers must continue to omit or ignore these fields.
  - `apps/web/src/components/settings/AboutVersionTitle.tsx` and its browser test: show the Mac’s
    commit/date from config; `AuthorizedClientsSettings.tsx`: show the last recorded device version.
  - `apps/mobile/app.config.ts`, `src/lib/authClientMetadata.ts`, `src/connection/platform.ts`,
    `src/features/triage/usePrepareTriage.ts`, `src/features/settings/SettingsAboutRouteScreen.tsx`,
    and `scripts/update-mtalk-ios.sh`: embed commit/date, show it in About, send commit in the
    existing version metadata, and verify the stamp on incremental iOS updates too.
  - Both apps’ `src/i18n/translations/*.json`: account-card totals, pace and remaining-quota note.
    Fork-only logic/UI lives in the apps’ and client-runtime’s `src/mtalk/` directories; build
    stamping is in `scripts/mtalk/mobile-build-info.ts`.
- **On conflict:** retain the three-provider filters while preserving upstream pooled views for
  all other providers. Keep raw shared readings and thread/widget usage semantics. Reuse the pool’s
  blocked-session adjustment for card windows. Keep full emails confined to Limits, disabled-state
  guards, reset confirmation and raw-error disclosure. Keep version persistence and wire fields
  optional. Read the About stamp once per server process from its running bundle only; source runs
  show dev. Preserve the updater’s pre-existing installed-app fallback independently of About.
- **Still works when:** shared row/message tests, off/error and reset browser tests, SessionStore
  version/connection-time tests and the real WebSocket version-forwarding fixture pass; About and
  incremental Expo config tests pass; other providers still open segment popovers; check:mtalk
  reports no violations.

## Workstreams

- **What it does:** a second sidebar view groups named work across machines, sorts unplaced threads with Luna/Haiku/Hydrogen, and provides live lanes, decisions, messages and briefs. A per-device Settings switch disables the feature. Organizer state is isolated in `workstreams.sqlite`.
- **Upstream files touched:**
  - `apps/server/src/auth/RpcAuthorization.ts`
  - `apps/server/src/git/GitManager.test.ts`
  - `apps/server/src/observability/RpcInstrumentation.ts`
  - `apps/server/src/orchestration-v2/ProviderEventIngestor.test.ts`
  - `apps/server/src/provider/Drivers/CodexManagedProvider.ts`
  - `apps/server/src/provider/providerMaintenanceRunner.test.ts`
  - `apps/server/src/pullRequest/PullRequestReviewGuideService.test.ts`
  - `apps/server/src/server.ts`
  - `apps/server/src/speech/http.test.ts`
  - `apps/server/src/textGeneration/CodexTextGeneration.test.ts`
  - `apps/server/src/textGeneration/CodexTextGeneration.ts`
  - `apps/server/src/textGeneration/TextGeneration.ts`
  - `apps/server/src/ws.ts`
  - `apps/web/src/components/CommandPalette.tsx`
  - `apps/web/src/components/Sidebar.tsx`
  - `apps/web/src/components/ui/sidebar.tsx` (`hidden` passes through so the Threads list keeps its scroll while Workstreams shows)
  - `apps/web/src/hooks/useHandleNewThread.ts` (clears a draft's workstream assignment when the draft is reused outside Workstreams)
  - `apps/web/src/i18n/translations/de.json`
  - `apps/web/src/i18n/translations/en.json`
  - `apps/web/src/i18n/translations/es.json`
  - `apps/web/src/i18n/translations/fr.json`
  - `apps/web/src/i18n/translations/ja.json`
  - `apps/web/src/i18n/translations/ko.json`
  - `apps/web/src/i18n/translations/pl.json`
  - `apps/web/src/i18n/translations/pt-BR.json`
  - `apps/web/src/i18n/translations/ru.json`
  - `apps/web/src/i18n/translations/sv.json`
  - `apps/web/src/i18n/translations/zh.json`
  - `apps/web/src/routeTree.gen.ts`
  - `apps/web/src/routes/_chat.settings.general.tsx`
  - `apps/web/src/routes/_chat.workstreams.tsx`
  - `apps/web/src/routes/_chat.workstreams_.$workstream.tsx`
  - `apps/web/src/routes/_chat.workstreams_.ungrouped.tsx`
  - `apps/web/src/uiStateStore.test.ts`
  - `apps/web/src/uiStateStore.ts`
  - `packages/client-runtime/package.json`
  - `packages/contracts/src/clientRpcPermissions.ts`
  - `packages/contracts/src/index.ts`
  - `packages/contracts/src/rpc.ts`
  - `packages/contracts/src/settings.ts`
  - `packages/provider-core/src/server/textGeneration.ts`
  - `packages/provider-core/src/server/textGenerationOperations.ts`
  - `packages/provider-core/src/server/lazyAdapter.ts` and its test (`generateWorkstreamJson` on the lazily loaded text generation every driver now uses)
  - `packages/provider-fx/src/server/driver.ts`
  - `packages/provider-kiro/src/server/driver.ts`
  - `packages/provider-muse/src/server/textGeneration.ts`
  - `packages/provider-opencode/src/server/driver.ts`
  - `packages/provider-opencode/src/server/textGeneration.ts`
  - `packages/shared/package.json`
- **Fork-only implementation:** `apps/server/src/mtalk/workstreams/`, `apps/web/src/mtalk/workstreams/`, `packages/contracts/src/mtalk/workstream*`, `packages/client-runtime/src/mtalk/workstream*`, `packages/shared/src/mtalk/workstreamPlacement.ts`.
- **On conflict:** preserve the reserved tag format, strict cheap-model allowlist, isolated store, client-only triggers and per-device off gate. Reapply registrations without importing upstream grouping machinery.
- **Still works when:** focused workstream tests, package typechecks, translation catalogs, `vp run check:mtalk`, and `vp run check:changed` pass. Real-app proof remains with the briefing session.

### Workstream chat (v3)

- **What it does:** each workstream page starts with the normal local draft composer, including images, files, context and the model picker. Send to Auto uses one cheap-model routing call; choosing a thread sends directly, queued as Mark. New work starts a tagged thread in a worktree from the default branch. Durable receipts sync across devices, survive renames and merges, and highlight the destination. The lazily created lead answers workstream-wide questions and cannot send to members. Legacy Sent-to cards remain readable, and Updates omit replies already shown under Your move.
- **Upstream files touched:**
  - `evals/package.json` (+1/−0): Register the routing eval runner.
  - `evals/README.md` (+1/−0): Index the routing quality eval.
  - `apps/web/src/i18n/translations/zh.json` (+1454/−861): Translate the routing picker and receipt copy.
  - `apps/web/src/i18n/translations/sv.json` (+1687/−1042): Translate the routing picker and receipt copy.
  - `apps/web/src/i18n/translations/ru.json` (+1673/−1019): Translate the routing picker and receipt copy.
  - `apps/web/src/i18n/translations/pt-BR.json` (+1768/−1116): Translate the routing picker and receipt copy.
  - `apps/web/src/i18n/translations/pl.json` (+1772/−1107): Translate the routing picker and receipt copy.
  - `apps/web/src/i18n/translations/ko.json` (+1756/−1104): Translate the routing picker and receipt copy.
  - `apps/web/src/i18n/translations/ja.json` (+1741/−1089): Translate the routing picker and receipt copy.
  - `apps/web/src/i18n/translations/fr.json` (+1674/−1013): Translate the routing picker and receipt copy.
  - `apps/web/src/i18n/translations/es.json` (+1781/−1115): Translate the routing picker and receipt copy.
  - `apps/web/src/i18n/translations/en.json` (+1800/−1165): Translate the routing picker and receipt copy.
  - `apps/web/src/i18n/translations/de.json` (+1809/−1138): Translate the routing picker and receipt copy.
  - `apps/web/src/components/chat/useComposerSend.ts` (+377/−61): Redirect prepared composer snapshots with uploads, context, model selection and guarded restoration.
  - `apps/server/src/auth/RpcAuthorization.ts` (+38/−0): Authorize send and receipt reads; apply provider sign-out checks to the nested message.
  - `apps/server/src/mcp/toolkits/attachment/handlers.ts` (+2/−1): Use ordinary attachment-send behavior; answer-only leads are denied before this handler.
  - `apps/server/src/mcp/toolkits/core.test.ts` (+64/−0): Regression test for lead attachment-send denial.
  - `apps/server/src/mcp/McpHttpServer.ts` (+18/−8): Register the fork-owned caller-only Workstream toolkit.
  - `apps/server/src/mcp/OrchestratorMcpService.ts` (+18/−40): Deny messages sent by answer-only workstream leads.
  - `apps/server/src/observability/RpcInstrumentation.ts` (+47/−0): Classify send and receipt reads for existing local instrumentation.
  - `apps/web/src/components/ChatMarkdown.tsx` (+7/−1): File-link actions reach the full embedded thread.
  - `apps/web/src/components/ChatView.tsx` (+180/−34): Embed a local draft, expose the send redirect and receipt slot, and hide thread-only controls.
  - `apps/web/src/components/CommandPalette.tsx` (+31/−3): Separate fork hooks for workstream navigation and lead hiding/Gather insertion.
  - `apps/web/src/components/Sidebar.tsx` (+212/−444): Hide leads; add the fork Select control and select-mode/search-row handling.
  - `apps/web/src/components/Sidebar.browser.test.tsx` (+93/−1): Check that navigation clears the previous row's active state.
  - `apps/web/src/components/ThreadContextChip.tsx` (+14/−0): Fork-owned page callback intercepts thread links.
  - `apps/web/src/components/chat/MarkdownThreadLink.tsx` (+15/−11): Linked-machine links use the page callback.
  - `apps/web/src/components/chat/MessagesTimeline.logic.ts` (+30/−2): Dedicated Sent-to row, run association and stable identity.
  - `apps/web/src/components/chat/MessagesTimeline.tsx` (+2/−0): Render the fork-owned Sent-to card.
  - `apps/web/src/components/chat/useThreadLifecycle.tsx` (+6/−0): Related-thread/subagent links open page-owned tabs.
  - `apps/web/src/components/settings/SidebarRowLayoutRow.tsx` (+1/−0): Icon for the shared workstream layout item.
  - `apps/web/src/components/sidebar/SidebarThreadRow.tsx` (+71/−120): Render the layout item and pass search-row click events.
  - `apps/web/src/lib/openPullRequestLink.ts` (+3/−0): Reach the full embedded thread before opening its PR panel.
  - `apps/web/src/session-logic.ts` (+28/−0): Project completed forward/send tools into Sent-to timeline entries.
  - `apps/web/src/threadSelectionStore.test.ts` (+59/−10): Cover ordinary modifier selection and explicit Select mode separately.
  - `apps/web/src/threadSelectionStore.ts` (+42/−10): Explicit Select mode starts empty; ordinary modifier selection retains the open-thread seed.
  - `packages/client-runtime/src/threadRowLayout.ts` (+7/−5): Add the user-arrangeable workstream layout token.
  - `packages/contracts/src/clientRpcPermissions.ts` (+57/−0): Client permission declarations for send and receipt reads.
  - `packages/shared/package.json` (+20/−0): Export the fork-owned Workstream chat helpers.
  - `packages/shared/src/t3McpToolPresentation.ts` (+9/−0): Recognize read, forward and start MCP tool IDs.
  - `packages/shared/src/toolOutput.test.ts` (+57/−0): Compacted, failed, agent-written and long forward output cases.
  - `packages/shared/src/toolOutput.ts` (+49/−1): Preserve forward metadata and extract Sent-to references.
  - `apps/server/src/auth/RpcAuthorization.test.ts` (+113/−0): Cover sign-out authorization through the one-call send contract.
  - `apps/server/src/mcp/McpInvocationContext.ts` (+7/−12): Hide Workstream tools from outside clients and subagents.
  - `apps/server/src/mcp/McpToolAccess.ts` (+48/−0): Deny lead sends before local or peer forwarding.
  - `apps/server/src/mcp/McpToolAccess.test.ts` (+119/−0): Prove lead sends and delegation escape hatches are denied without changing ordinary callers.
  - `apps/server/src/mcp/toolkits/thread/handlers.ts` (+6/−44): Refuse lead answers or declines of member requests.
  - `apps/web/src/components/chat/ThreadTimeline.tsx` (+8/−1): Optional fork-owned setup filter.
  - `apps/web/src/components/sidebar/SidebarThreadHeader.tsx` (+3/−0): Optional small Select control beside search.
  - `apps/web/src/hooks/useIncrementalTimelineEntries.ts` (+1/−0): Invalidate card projections when Workstreams toggles.
  - `apps/web/src/session-logic.test.ts` (+55/−0): Keep ordinary sends grouped when Workstreams is off.
  - `apps/web/src/i18n/translations/*.json`: generated web copy.
  - `apps/web/src/components/sidebar/SidebarDraftBlock.tsx` (+4/−2): Exclude workstream composer sessions from the Threads draft list.
- **Fork-only implementation:** `apps/server/src/mtalk/workstreams/` (WorkstreamMcpToolkit, chatRules), `apps/web/src/mtalk/workstreams/` (Chat, ChatLayout, SentCard, ReturnLine, Updates, chatTimeline, SelectBar, RowLabel, gather, gatherPalette), `packages/shared/src/mtalk/workstreamChat.ts`.
- **Delivery:** workstream sends deliver exact user text and local attachments through the server router with `queue_after_active` and stable command receipts. A fork-only guard checks live membership, settlement, archive/deletion and pending requests under the orchestrator's dispatch lock. Starts validate local projects and finish tagging and receipt persistence without interruption. Other Macs are named with an Open link for direct messaging. No outbox, client delivery loop, expiry, acknowledgements or polling remains; legacy outbox tables stay unused. Sent cards read tool results and the live target. Lead sends, launches, delegation, scheduling, queue writes, interrupts and responses are refused before local handling or peer forwarding.
- **Additional upstream hooks:** `apps/server/src/orchestration-v2/Orchestrator.ts` invokes the fork guard under the command lock and carries initial tags from `packages/contracts/src/orchestrationV2.ts`. Keep both hooks together. Mobile catalogs include the Workstream layout label; title remains the first fallback item.
- **Ship-pass recovery:** rename checks the complete member list before moving chat records, offline members remain failures, and no-lead/no-organizer renames only change tags. Partial first-launch text moves into the lead composer. Authoritative stale tabs are pruned; name-keyed drafts keep null prototypes.
- **On conflict:** keep routed sends as copies of the user's own message, lead exclusion from grouping and Threads, and the composerTop/redirectSend hooks optional so upstream ChatView callers are unchanged.
- **Still works when:** the workstream unit and browser tests, package typechecks and `vp run check:mtalk` pass.

### Workstreams: In review

- **What it does:** PRs whose agents are done and that wait on people get an **In review** sidebar section and a Review lane step that name which teammates were asked, who approved, commented or must re-review, and how long it has waited. Ready-to-merge and no-reviewer PRs count toward Needs you; briefs and the workstream lead read the same phase. Bots and other non-teammates are only counted. Each workstream sits in exactly one sidebar section: it moves to In review only when everything open in it waits on reviewers (Working rows keep an "N in review" chip; In review rows note "+N idle" threads). The workstream page groups its PRs and threads by whose move it is (Your move, Agents working, Waiting on reviewers, Parked, Done), and a workstream composer with compact synced receipts stays docked below the page. Open thread reaches the answer-only lead conversation.
- **Upstream files touched:**
  - `packages/source-control-github/src/server/pullRequestBatches.graphql` (+58/−1) and generated `pullRequestBatches.graphql.ts`, `schema/github.graphql.ts`: github.com-gated review fields on the batched summary (`latestOpinionatedReviews(writersOnly)`, `reviewRequests`, review timeline, `mergeStateStatus`, auto-merge, merge queue).
  - `packages/source-control-github/src/server/gitHubPullRequestJson.ts` (+134/−2): map those fields into `review`; required checks resolved from the existing check-context pager with rerun dedupe.
  - `packages/source-control-github/src/server/GitHubPullRequestApi.ts` (+51/−9): page required checks only for failing rollups, degrade to null on errors, retry an invisible-team FORBIDDEN without review fields; summary batch size 10.
  - `packages/contracts/src/pullRequest.ts` (+55/−0), `packages/contracts/src/threadPullRequest.ts` (+3/−0): optional `review` (`PullRequestReviewSummary`, `PullRequestMergeState`) on summaries and thread snapshots.
  - `packages/source-control-core/src/server/PullRequestProvider.ts` (+2/−0), `apps/server/src/pullRequest/PullRequestService.ts` (+3/−0): pass `review` through.
  - `apps/server/src/orchestration-v2/PullRequestSyncReactor.ts` (+32/−15): copy/compare `review`, keep the last review and known merge state when a read lacks them, and keep open PRs on settled-only threads syncing every 15 minutes.
  - Tests: `GitHubPullRequestApi.test.ts`, `gitHubPullRequestJson.test.ts`, `PullRequestSyncReactor.test.ts`.
  - `apps/web/src/i18n/translations/*.json`: generated and translated web copy.
- **Fork-only implementation:** `reviewPhase`/`prBlocker` and sections in `packages/client-runtime/src/mtalk/workstreams.ts`; `laneMove`/`nextStep` and catch-all lanes in the same file; `apps/web/src/mtalk/workstreams/{ReviewStatus,Chrome,Page,Chat,ChatLayout,Actions,Brief,Engine,hooks}`; `WorkstreamPrPhase` and snapshot `prs` in `packages/contracts/src/mtalk/workstreams.ts`; brief/lead text in `apps/server/src/mtalk/workstreams/{WorkstreamOrganizer,prompts,chatRules}.ts`; design in `docs/mtalk/workstreams/README.md` ("In review").
- **On conflict:** keep `review` optional and absent off github.com; keep teammate verdicts from `latestOpinionatedReviews` (not `latestReviews`, which drops re-requested reviewers' standing verdicts); keep unknown required-check state on a failing rollup a blocker; keep the settled-open slow sync.
- **Still works when:** the four targeted suites above plus `packages/client-runtime/src/mtalk/workstreams.test.ts` and `apps/server/src/mtalk/workstreams/` pass, package typechecks pass, and a dev server reading a real PR shows its reviewers under In review.

### Your mTalk App — config service and generated workspace (Phase 1, server)

- **What it does:** creates the reserved Your mTalk App project under the configured mTalk home (inside the state directory for isolated dev instances),
  generates machine instructions, bundled guides and contract-derived JSON Schemas, and preserves
  NOTES.md. A fork-only config service handles reversible preferences, owner-approved code-running
  changes, forbidden lock-out/destructive actions, redacted reads, a 30-day SQLite journal and undo.
  RPC, five searchable MCP tools and `mtalk settings` / `mtalk docs` share it. CLI commands require
  the running server; confirmations expire after 15 minutes and stale edits/undo are refused.
- **Upstream registration hooks:** `packages/contracts/src/{index,rpc,clientRpcPermissions}.ts`
  expose the fork's contracts and scope checks; `apps/server/src/{server,ws,binCli}.ts` mount the
  service, startup workspace/project, RPCs and CLI; `auth/RpcAuthorization.ts` declares readable RPCs;
  `observability/RpcInstrumentation.ts` categorizes the methods without exporting telemetry.
  `project/ProjectService.ts` protects the stable reserved id. `feedback/FeedbackReport.ts` lists the
  `mtalk settings …` and `mtalk docs` commands as feedback subjects. `mcp/McpHttpServer.ts` registers the
  five tools; `mcp/McpToolAccess.ts` applies the existing write checks only to a mixed tool's write
  action, so read-only linked callers can still list changes. `provider/agentContextBudget.json`
  records the measured tool cost. `apps/server/vite.config.ts` bundles the current curated guides;
  `evals/mcp-tool-use/run.ts` imports the fork toolkit for the three fork behavior cases.
- **On conflict:** keep implementation in `src/mtalk/app/` and `contracts/src/mtalk/appConfig.ts`.
  Keep `mtalk-app.sqlite` separate from `statev2.sqlite`; no upstream database migration is added.
  Preserve environment scope checks, live-thread/mode/link restrictions, exact-diff owner approval,
  and secret handling when remounting the hooks. Config tools use the existing deferred discovery
  in ordinary threads; no always-load annotation is added.
- **Still works when:** isolated config/transport tests exercise all tiers, confirmation and undo,
  retention, secret refusal/redaction, caller restrictions, schemas, docs, NOTES preservation and
  reserved-project mutations; `check:changed` and `check:mtalk` pass. Client entry points and Recent
  changes UI are in the next entry.

### Your mTalk App — clients (Phase 1, web, desktop, mobile)

- **What it does:** **Ask mTalk** in the Settings header, a "Your mTalk App" command palette group
  (also in `>` actions mode), and a "Your mTalk App" section at the top of mobile Settings start a
  Settings chat in the reserved project on a named machine; a chosen machine that is offline
  disables the button, and one that is gone hides it, instead of falling back to another.
  Settings → General (web/desktop) and Settings → Your mTalk App → Recent changes (mobile, pinned
  to one machine) list journaled changes with Undo and Approve, a Refresh button, refetch on each
  visit, and Show more past 20 rows, then past the latest 50 up to the 200 the server returns
  (`mtalk.config.changes` takes an optional `limit`; older servers ignore it). Approve, and Undo of
  a tier-2 or tier-3 change, first show the full redacted before and after values and say the
  change can run code on the named machine; the review's confirm button is off while the machine
  is away, write access is gone or another action runs. A done Undo or Approve keeps its row's
  button off until the refetched list shows it, even past the 15-second refetch wait; a failed one
  settles at once. The optional "History warehouse" card is in web/desktop
  Settings → General only (mobile reaches the guide through a Settings chat): it explains owner-run
  BigQuery export, shows the bundled guide from the local server, and can start a Settings chat
  about it; nothing contacts BigQuery. Project lists, pickers and the palette leave the reserved
  project out until it has an open thread (Cmd+N groups projects the same way); it never becomes
  the remembered, last-used or default project and never counts as a project for first-run
  onboarding or the sidebar and mobile Home empty states. Its project pages, the sidebar, command
  palette and draft hero offer no rename, pin, archive or removal. Entry points appear only where the server has the reserved project, so older
  servers show nothing.
- **Upstream files touched:**
  - `packages/client-runtime/package.json` (`./mtalk/app` export)
  - `apps/web/src/routes/_chat.settings.tsx` (`<AskMtalkButton />`)
  - `apps/web/src/components/settings/SettingsPanels.tsx` (`<MtalkAppGeneralSections />` after App Updates)
  - `apps/web/src/components/CommandPalette.tsx` (`useMtalkAppPaletteGroups` beside workstreams, kept
    in `>` mode)
  - `withoutIdleMtalkAppProjects` on project lists: `apps/web/src/hooks/useSidebarProjectGroups.ts`,
    `apps/web/src/components/CommandPaletteLookups.ts`,
    `apps/web/src/shortcuts/chatRouteCommands.ts` (Cmd+N's project groups), and on mobile
    `features/home/HomeRouteScreen.tsx`, `features/home/HomeScreen.tsx`,
    `features/threads/ThreadNavigationSidebar.tsx`, `features/threads/new-task-flow-provider.tsx`
    and `features/keyboard/CommandPalette.tsx`
  - `isMtalkAppProject` exclusions: `apps/web/src/hooks/useHandleNewThread.ts`
    (`resolveDefaultProjectRef`), `apps/web/src/routes/_chat.index.tsx` (most recent project),
    `apps/web/src/components/onboarding/FirstRunGate.tsx` (project count),
    `apps/web/src/components/Sidebar.tsx` (`hasUserProjects` for New thread and "No projects
    yet"), `apps/mobile/src/features/home/HomeScreen.tsx` (empty-state project count),
    `apps/web/src/components/desktop/SnapShotCoordinator.tsx` (`useRememberLastUsedProject`),
    `apps/web/src/hooks/useProjectGroupUpdate.ts` (`canOrganizeProjectGroup`, so no Pin anywhere)
    and `apps/mobile/src/features/threads/useRememberThreadProject.ts` (last project, like scratch)
  - `packages/contracts/src/rpc.ts` (`MtalkConfigChangesInput` payload) and `apps/server/src/ws.ts`
    (passes `limit` to `MtalkConfigService.changes`)
  - `apps/web/src/components/settings/ProjectSettingsPanel.tsx` and
    `apps/mobile/src/features/settings/SettingsProjectOverviewRouteScreen.tsx`: a `reserved` flag
    that disables the name field and hides the Organize (pin, archive), checkout removal and Danger
    sections
  - `apps/mobile/src/features/settings/SettingsRouteScreen.tsx` (`useMtalkAppSettingsSections`),
    `apps/mobile/src/features/settings/settings-search.ts` (keywords for the two rows, and an
    optional `searchId` so per-machine row ids share one keyword entry), `apps/mobile/src/Stack.tsx`
    (`SettingsMtalkAppChanges` screen), `apps/mobile/vite.config.ts` (react test list)
  - Translations: the 22 web and mobile catalogs in `apps/{web,mobile}/src/i18n/translations/`
  - Tests: `apps/web/src/components/settings/ProjectSettingsPanel.browser.test.tsx`,
    `apps/web/src/components/CommandPalette.browser.test.tsx` ("Your mTalk App" cases),
    `apps/web/src/hooks/useHandleNewThread.test.ts` (default project skips it),
    `apps/web/src/shortcuts/chatRouteCommands.test.ts` (one project plus an idle Your mTalk App) and
    `apps/mobile/src/features/settings/settings-search.test.ts` (`searchId`)
- **Fork-only implementation:** `packages/client-runtime/src/mtalk/app.ts`,
  `apps/web/src/mtalk/app/`, `apps/mobile/src/mtalk/app/`.
- **On conflict:** take upstream's change, then re-add the hooks above. The Recent changes row on
  mobile opens its page with `openSettings` instead of a `SettingsPageTarget`: adding a 26th target
  breaks `SettingsRow`'s `navigation.navigate(target)` union typing.
- **Still works when:** `packages/client-runtime/src/mtalk/app.test.ts`,
  `apps/web/src/mtalk/app/MtalkApp.browser.test.tsx`, the ProjectSettingsPanel, CommandPalette,
  `chatRouteCommands`, `useHandleNewThread` and `settings-search` cases,
  `apps/server/src/mtalk/app/App.test.ts` and `apps/mobile/src/mtalk/app/MtalkApp.test.tsx` pass, with web and mobile
  typecheck, `gt generate --check` and `vp run check:mtalk`.

### Chat minimap system audio sync off by default

- **What it does:** keeps desktop chat minimap system audio sync off by default (`defaultEnabled = false`) so mTalk does not prompt for macOS Screen & System Audio Recording permission on launch; users can still opt in under **Settings → Appearance → Sync minimap to system audio**.
- **Upstream files touched:** `apps/web/src/components/chat/minimapAudioSync.ts`, `docs/user/appearance.md`.
- **On conflict:** keep the local-storage fallback default at `false` instead of `isElectron`, and keep the opt-in wording in `docs/user/appearance.md`.
- **Still works when:** `apps/web` typechecks, lints, and `useMinimapAudioSync()` defaults to `false` when `t3code.minimapSystemAudio` is unset.

### Composer context strip on by default

- **What it does:** keeps the branch and worktree context strip visible below the composer after a
  git-repo thread starts by default (`persistComposerContextStrip` defaults to `true`), while
  keeping the **Settings → Appearance → Advanced → Composer context** switch as an opt-out.
- **Upstream files touched:** `packages/contracts/src/settings.ts`,
  `packages/contracts/src/settings.test.ts`,
  `apps/desktop/src/settings/DesktopClientSettings.test.ts`,
  `apps/web/src/components/ChatView.machinePick.browser.test.tsx`, `docs/user/appearance.md`.
- **On conflict:** keep `persistComposerContextStrip`'s decoding default at `true` and keep the
  updated `docs/user/appearance.md` wording.
- **Still works when:** `packages/contracts/src/settings.test.ts` (`composer context strip default`),
  `apps/desktop/src/settings/DesktopClientSettings.test.ts`, and
  `apps/web/src/components/ChatView.machinePick.browser.test.tsx` pass.

### Project parity in Settings (web and desktop)

- **What it does:** Projects shows repository presence across saved machines, up to three machine
  columns with a remembered swap menu, a missing filter, and a scoped missing group. Checkouts
  lists missing machines and repository checkouts outside the current sidebar group. Add reuses
  tracked cloning while Settings stays open, with progress, file-copy errors, cancel and retry.
- **Upstream files touched:** `packages/client-runtime/package.json` exports the pure fork model;
  `apps/web/src/components/settings/ProjectsSettings.tsx` enables the chooser hook in
  `SettingsScopeNotice.tsx`; `ProjectSettingsPanel.tsx` adds the checkout rows;
  `AddProjectToMachineDialog.tsx` adds the stay-on-page option and omits ignored-file listing for
  offline sources; `apps/web/src/lib/addProjectToMachine.ts` exposes existing file-copy state;
  `apps/web/src/components/settings/settingsSearch.ts`, `SettingsSidebarNav.tsx`, and
  `apps/web/src/components/CommandPaletteSettingsItems.tsx` expose the missing-filter entry;
  `apps/web/src/i18n/translations/*.json` contain the copy.
  `ProjectSettingsPanel.logic.test.ts` aligns two existing expectations with mTalk branding.
  `AddProjectToMachineDialog.browser.test.tsx` covers staying in Settings and offline sources;
  `ProjectSettingsPanel.browser.test.tsx` supplies full environment fixtures and covers unpaired
  machines and filtering scratch rows.
  Fork-only implementation: `packages/client-runtime/src/mtalk/projectParity*` and
  `apps/web/src/mtalk/projects/`; `FleetSettingsPanel.tsx` links to the list and saves the clone folder only when edited.
- **On conflict:** keep the upstream chooser and checkout controls, reapply the small fork hooks,
  and retain the dialog option without changing existing Run on navigation. Presence uses the
  repository identity of origin. The web list reads the primary catalog once to name unpaired Macs;
  presence has no polling.
- **Still works when:** parity model tests and targeted Settings checks pass; a real client shows
  missing machines and can clone, cancel and retry while staying in Settings.

### Project parity catalog and agent clones

- **What it does:** the fleet catalog replaces presence on every sync, preserves every checkout,
  separates non-GitHub hosts, and reports machine reachability and last sync. GitHub keeps its
  `owner/repo` keys; existing fleet-index databases migrate in place. Agent repository adds use
  the UI's tracked clone and Add project folder, wait by default, and accept linked callers under
  the same full-access rule as `t3_project_create`.
- **Upstream files touched:** `apps/server/src/ws.ts` calls the extracted
  `apps/server/src/project/ProjectCloneStart.ts` with the same registration and enrichment hooks;
  `packages/contracts/src/mtalk/fleet.ts`
  adds optional machines and wait fields, and nullable clone-root patches to clear an override.
  `evals/mcp-tool-use/run.ts`, its README and fleet cases
  expose and exercise the real fleet tools. Fork implementation lives in `apps/server/src/mtalk/fleet/`.
- **On conflict:** keep clone behavior upstream owns in one shared start function used by WebSocket
  and fleet callers. The checkout-reuse hook turns a repository-identity timeout into a clone error
  rather than treating the folder as reusable. Preserve GitHub key compatibility, per-project presence and optional wire fields. Never migrate the main state database for this index.
- **Still works when:** targeted `Fleet.test.ts` and `ProjectCloneTracker.test.ts` pass; the three `mtalk-fleet` eval cases cover catalog freshness and
  waiting versus background clones.

### Project parity in Settings (mobile)

- **What it does:** Settings → Code → Projects lists projects and missing machines, keeps offline
  last-known presence, and offers Add, clone progress, Cancel and Retry. A remembered machine picker
  swaps the three machines judged by the list; Checkouts still shows every saved machine. Scratch
  folders stay in their own No project group without parity.
- **Upstream files touched:**
  `apps/mobile/src/features/settings/SettingsProjectOverviewRouteScreen.tsx` mounts the fork list,
  adds All projects, a parity checkout count and extra machine rows, and permits cached-only project
  pages. `apps/mobile/src/features/projects/AddProjectDestinationRoute.tsx` and
  `AddProjectScreen.tsx` accept an opt-in return-to-Settings flag; the existing
  `AddProjectScreen.test.ts` proves that path never opens a draft.
  `apps/mobile/src/persistence/mobile-preferences.ts` stores the shown machine IDs per device.
  Clone streams retain upstream's shared idle lifetime for all mobile consumers.
  `apps/mobile/src/i18n/translations/*.json` contain the localized copy.
  Fork-only implementation: `apps/mobile/src/mtalk/projects/`. The existing pure
  `packages/client-runtime/src/mtalk/projectParity.ts` now chooses the latest settled clone record
  so a successful retry into another folder supersedes an earlier failure; its regression test
  covers that case.
- **On conflict:** preserve upstream project editing and filter menus; reapply the small fork
  hooks. Keep return-to-Settings opt-in so existing clone and handoff navigation stays intact.
  Reuse project snapshots and clone streams, with no new request, timer, contract or mobile file copy.
- **Still works when:** mobile and shared parity tests pass, the mobile catalogs validate, and a
  real phone and iPad can browse all machines, add a missing checkout and stay in Settings while
  cloning, cancelling and retrying.

## Demand-driven fleet usage gathering

- **Why:** a locked Mac must answer usage requests, and a sleeping Mac's last readings must survive
  the gatherer's restart. The saved usage host now chooses the preferred gatherer instead of
  filtering accounts out of the merge.
- **Upstream hooks:** `apps/server/src/{server,ws}.ts` register the gathering service, RPC and opted-in
  compact config updates; `usage/UsageLimitSources.ts` coalesces requested reads and removes its
  unconditional startup read. Contracts and client RPC/session/config projections carry the new
  optional snapshot and subscription flag. `shared/src/usageLimits.ts` adds gathered readings while
  retaining the freshest direct reading and suppresses actions without a direct connection.
  Web `AppRoot.tsx` and mobile `App.tsx` mount foreground demand, with the native app's connection
  and server config opt-ins. Translation catalogs contain account holders and reachability copy.
- **Fork implementation:** `mtalk/usage/` in server, contracts and clients; the existing fleet service
  supplies verified Cloudflare HTTPS pulls with feed tokens. Search feeds keep their existing routes
  and peer-link compatibility. Gathering has no server timer and never exposes a hub port.
- **Proof:** targeted gathering/persistence, lifecycle/failover, merge/provenance, source coalescing
  and authenticated peer-pull tests; uncached package typechecks; formatter/linter; web/mobile catalog
  checks; fork invariants. Real multi-Mac sleep/lock and installed-client checks belong to the parent
  integration pass; this implementation worker does not launch dev servers.
