# Split Updater (App-Code Overlay + Shell Separation)

## Problem & Goal

Previously, every mTalk update on macOS — even a small server or UI change — replaced the entire `/Applications/mTalk.app` bundle, forcing a full Electron quit, LaunchServices re-registration, and app relaunch. That made routine updates slow, tore down every running agent turn and Cloudflare fleet tunnel, and magnified macOS 27's "Running in Background" zero-window failure modes whenever a launch or swap hit a window-reveal edge case.

**Goal:** Keep the signed `/Applications/mTalk.app` shell running in place for the ~80–89% of releases that only change server and/or web JavaScript, while reserving full `.app` replacement strictly for changes to Electron, desktop main/preload code, entitlements, or native/external runtime dependencies. Alongside that, close the remaining macOS zero-window / asset-fallback bugs independently as Phase 0.

## Upstream Prior Art

Checked `pingdotgg/t3code` PRs, issues, and `upstream/main` commits through `21cb57455c` (mTalk synced through `0e60a16384`):

- **#51214** (merged) — `DesktopCustomFrontend`: native folder selection and hot reload for local web dev; desktop-only, kept independent and higher priority than production overlays.
- **#55997, #55742, #55492, #54316, #54964, #54688, #54691** (merged, synced into mTalk) — hardened `serviceLauncher.ts` WAL/SHM database snapshots, `.restore-pending` crash recovery, `prepareTrial` activation gating before `ServerActivation`, migration progress on startup, and faster macOS socket shutdown. We directly reuse these battle-tested primitives rather than re-implementing them.
- **#38140** (open issue) — macOS 27 "Running in Background" after quit (upstream attributes it to Squirrel.Mac's ShipIt job; mTalk does not ship Squirrel/electron-updater, and our own analysis traced three remaining zero-window paths in `DesktopWindow.ts` and `DesktopClerk.ts`).
- Upstream has **no** split overlay updater on macOS; every desktop update remains a full `.app` swap.

## Options Considered

1. **Full `.app` swap only (status quo):** Simple, but tears down Electron and the signed bundle on every release.
2. **Two separate runtime overlay tiers immediately (`web`-only + `server`):** Covers ~8–22% pure-web releases with zero backend restart, but doubles serving/compatibility machinery (`http.ts` dynamic manifest cache, cross-generation version reporting, old-client reconnect assumptions) before proving the core relocation path.
3. **Phased split — Phase 0 (window & asset fixes) → Phase 1 (combined `server+web` app-code overlay) → Phase 2 (deferred zero-downtime `web`-only overlay):** One immutable generation directory shaped like `apps/server/dist` (with `client/` inside) covers ~86% of releases with a single clean activation/rollback model, minimal upstream diff, and zero `resolveStaticDir` breakage.

## Decisions

1. **Overlay split:** Ship **Phase 0** and **Phase 1 (`server+web` app-code overlay)** now; defer **Phase 2** (zero-downtime `web`-only overlay) cleanly until Phase 1 is proven in production.
2. **Release trust:** **HTTPS + `SHA256SUMS`** (matching today's full `.app` release trust, with zero Keychain signing key overhead). Always continue publishing full `mTalk-darwin-<arch>.tar.gz` + `SHA256SUMS` alongside `mTalk-appcode-<arch>.tar.gz` + `mtalk-release-manifest.json` so `install-mac-release.sh` and older Macs never break. `mtalk-release-manifest.json` is itself listed and verified in `SHA256SUMS`.
3. **Active agent turns:** **Refuse backend/shell restart by default** when agent turns or background commands are actively running, with an explicit **"Restart now"** (`force: true`) override across RPC, CLI, and UI.
4. **Open Electron windows on UI update:** **Show a "UI updated — Reload" banner** when turns, pop-outs, or voice input are active; auto-reload when idle. Never wait on a renderer acknowledgment for commit (eliminating false rollbacks on zero-window Macs and `DesktopCustomFrontend`). Hardlink the previous generation's hashed `client/assets/*` into the new generation so un-reloaded tabs stay functional while the banner is shown.
5. **Local `vp run update:mac`:** **Smart default** — deploy the fast `server+web` overlay when the installed `/Applications/mTalk.app` matches the current `shellCompatHash` and `nativeRuntimeHash`, and fall back to a full `.app` build when the shell changed or `--full` is passed.
6. **Optional `launchd` service Macs (`com.markwai.mtalk.service`):** Keep service-managed homes on full `.app` swaps; `mtalk service *` always runs the bundled `app.asar` entry so `appRuntime.ts` invariants hold.

## Architecture

### Phase 0 (Standalone Fixes)

- **`DesktopWindow.ts`:** Add `did-finish-load` alongside `ready-to-show` on macOS, add bounded reload retry on production main-frame `did-fail-load`, and show the connecting splash on Dock `activate` when zero windows exist and the backend is not ready yet.
- **`DesktopClerk.ts` + `DesktopApp.ts`:** Route `second-instance` through `desktopWindow.activate` when zero windows exist instead of no-oping.
- **`http.ts`:** Return `404` for missing `/assets/*` files instead of `200 index.html`.
- **`chunkReloadGuard.ts` + `apps/web/vite.config.ts`:** Key the chunk-reload guard by a per-build `VITE_MTALK_BUILD_ID` nonce (falling back to `APP_VERSION`).

### Phase 1 (Combined App-Code Overlay)

- **Storage & staleness-by-construction:** Overlays live under `~/.mtalk/overlays/<shellBuildId>/gen-<id>/` (`0700`), with an atomic `current` symlink. Any new full `.app` install produces a new `shellBuildId`, automatically ignoring older overlays without needing manual invalidation.
- **Artifact-derived compatibility hashes (`scripts/mtalk/compat-hash.ts`):**
  - `shellCompatHash`: Electron version + built `apps/desktop/dist-electron/**` (excluding `.map`) + `apps/desktop/resources/**` + `scripts/build-desktop-artifact.ts` + `scripts/mtalk/sign-mac-app.sh`.
  - `nativeRuntimeHash`: Electron version + `scripts/lib/{cli,desktop}-external-packages.ts` + `apps/{desktop,server}/package.json` + `pnpm-lock.yaml` + `native/{apple-speech,resource-monitor,browser-secret,libghostty-vt}/**` + `patches/**`.
  - Stamped into `Contents/Resources/mtalk-build-info.json` before codesigning and emitted into `mtalk-release-manifest.json`.
- **Zero-conflict module relocation (`apps/desktop/src/mtalk/overlayHook.ts`):** One `--require` preload hook (compiled to `dist-electron/mtalk/overlayHook.cjs` and proven on packaged Electron 44.12.2 / Node 24.23.0) prioritizes `app.asar/node_modules` for overlay bare specifiers and patches `Module._nodeModulePaths`, `Module.findPackageJSON` (catching `ERR_MODULE_NOT_FOUND` + `syncBuiltinESMExports()`), `Module.registerHooks`, and `child_process.{spawn,execFile,spawnSync,execFileSync}` ONLY when executing `process.execPath` with `ELECTRON_RUN_AS_NODE=1`. Never sets `NODE_OPTIONS`, avoiding leakage to agent subprocesses.
- **Multi-database trial & rollback:** Reuses `serviceLauncher.ts`'s `backupDatabaseOnce`, `restoreDatabaseBackup`, `discardDatabaseBackup`, `databaseRestorePending`, and `databaseBackupBlocker` across all four live SQLite databases (`statev2.sqlite`, `fleet-index.sqlite`, `workstreams.sqlite`, `mtalk-app.sqlite`, excluding `server-owner.sqlite`) via an unlisted bundled CLI command (`__overlay-db`). Candidate servers wrap `ServiceLauncherClient` at `server.ts` so `prepareTrial` holds `ServerActivation` (HTTP, commands, runtime state, Tailscale, tunnels) until Electron durably swaps `current`, writes `committed`, and receives `acked`. Failed DB restores keep backups and `trial.json` intact rather than discarding them.
- **File-based control plane:** In-app RPC, remote RPC, `mtalk update`, and `vp run update:mac` all stage into `gen-<id>/` (rejecting symlinks and `..`, stripping `.map`, carrying forward only the immediate predecessor's own hashed assets, never overwriting an active generation in place) and atomically write `request.json`. Electron's `DesktopOverlay` writes a live `supervisor.json` PID file, watches the overlay root, drives the trial with `DesktopBackendManager`'s dynamic `claimTrialExit` hook (so post-commit crashes still auto-restart), writes `status.json`, and reconciles unfinished trials on boot.
- **Escape hatches:** `View → Revert to Bundled App Code` menu item and a matching Startup Recovery button. If reverting hits exit code `76` (`incompatible-database`), Electron restores the overlay and explains why.

## Implementation

- **Phase 0:** `DesktopWindow.ts`, `DesktopClerk.ts`, `DesktopApp.ts`, `http.ts`, `chunkReloadGuard.ts`, `apps/web/vite.config.ts`.
- **Phase 1 Contracts & Build:** `packages/contracts/src/mtalk/remote.ts`, `packages/contracts/src/server.ts`, `packages/shared/src/mtalk/overlay.ts`, `scripts/mtalk/compat-hash.ts`, `scripts/mtalk/build-appcode-overlay.ts`, `scripts/mtalk/publish-mac-release.sh`, `scripts/update-mtalk-mac.sh`.
- **Phase 1 Server:** `apps/server/src/mtalk/overlay/` (`activeWork.ts`, `DatabaseTrial.ts`, `overlayDbCommand.ts`, `OverlayTrialClient.ts`, `extract.ts`), `apps/server/src/serviceLauncher.ts` (4 exports), `apps/server/src/server.ts` (1-line trial wrapper), `apps/server/src/binCli.ts` (`__overlay-db`), `apps/server/src/mtalk/remote/MtalkUpdateService.ts`, `apps/server/src/mtalk/remote/updateCommand.ts`, `apps/server/src/ws.ts`, `apps/server/src/terminal/Manager.ts`.
- **Phase 1 Desktop:** `apps/desktop/src/mtalk/overlayHook.ts`, `apps/desktop/src/mtalk/DesktopOverlay.ts`, minimal hooks in `DesktopBackendConfiguration.ts`, `DesktopBackendManager.ts`, `DesktopApp.ts`, `ElectronProtocol.ts`, `DesktopCliShim.ts`, `DesktopApplicationMenu.ts`, `DesktopStartupRecovery.ts`, `DesktopEnvironment.ts`, `apps/desktop/vite.config.ts`.
- **Phase 1 Web:** `apps/web/src/mtalk/appUpdate.logic.ts`, `apps/web/src/mtalk/appUpdateRuntime.tsx`, `apps/web/src/mtalk/useMtalkAppUpdates.ts`, `apps/web/src/mtalk/MtalkAppUpdateSection.tsx`, `apps/web/src/mtalk/UiUpdateBanner.tsx`, `apps/web/src/AppRoot.tsx`.

## Follow-ups (Deferred)

- **Phase 2 (zero-downtime web-only overlay):** Generation-aware `http.ts` static manifest cache + live web-asset swap without backend restart once Phase 1 is proven across real releases.
