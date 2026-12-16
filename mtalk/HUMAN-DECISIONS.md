# mTalk Upstream Sync — Human Decisions Queue

Automated upstream syncs (`vp run sync:upstream`) merge clean fixes automatically and append only genuine judgment calls (non-mechanical conflicts, ambiguous new upstream capabilities, or invariant-adjacent changes) here. Items accumulate until Mark reviews and resolves them.

## Open Decisions

## Resolved Decisions

- [x] `sync:0e60a16384` (2026-12-16): 495 upstream commits; 115 runner conflicts (76 code and test files, 33 catalogs, lockfile and workspace, 3 stripped patches, 1 stripped asset) resolved by fork-feature intent. Mark approved keeping upstream's desktop chat minimap audio sync on by default and excluding upstream's agent-made Home Screen widgets/App Intents (they target the stripped `apps/mobile-nitro`; upstream's server side stays behind its default-off `home_widgets` feature flag). Upstream claimed migration ids 148–149, so the overload-recovery index moved to `150_ProviderOverloadRecoveryIndex` and both legacy rows (134, 148) are forgotten. Per-path record in `mtalk/SYNC-REPORT.md` and the merge commit.
- [x] `cli-update-upstream-archive` (2026-12-09): Mark decided `mtalk update` updates /Applications/mTalk.app from `markwai/mTalk` releases, never upstream CLI archives. Step 1 registers the fork updater, requires an explicit `T3CODE_RELEASE_BASE_URL` mirror for pinned CLI runtimes, and narrows app shutdown to its GUI PID. Steps 2–3 install a shell shim into the existing versions layout that runs the app-bundled server without downloads; desktop attaches to that service. `serviceLauncherClient.repointLaunchers`' `t3` name is unreachable while `cloud/selfUpdate.ts` stays stubbed, so it is left alone. The runtime shim is still named `t3` because `serviceLauncher.ts` hardcodes that filename; changing it would require replacing the launcher protocol without user benefit.

- [x] `sync:763633210e` (2026-12-09): 302 upstream commits; 31 code conflicts resolved by fork-feature intent. Earlier sync decisions reconfirmed by Mark (strip `apps/mobile-nitro`, Antigravity PATH rules, no upstream CLI over SSH, `upstreamVersion` bump, linked environments on, Guest links hidden, keep fork-carrying tests). Upstream beta thread groups adopted, then made always-on in M4. Also arrived: desktop pop-out thread windows (Labs, off) and View → Use Custom Frontend…, kept with mTalk's key folder and without T3 Tools' legal copy; Mark chose to keep it.
- [x] `ssh-official-cli-fallback` (2026-12-08): SSH setup no longer downloads upstream's CLI archive; it asks the user to install mTalk on the host unless a mirror is configured.
- [x] `remote-device-host-t3-dir` (2026-12-08): remote device hosts use `$HOME/.mtalk/device`; `check:mtalk` rejects `.t3/device` in product code.
- [x] `sync:c91e94830d` (2026-12-08): 110 merge conflicts resolved by fork-feature intent; `apps/mobile-nitro` stripped; provider compatibility gated on the synced upstream version. Per-file record in `mtalk/SYNC-REPORT.md` and the merge commit.
- [x] `sync:a542d25f85` (2026-12-04): 9 merge conflicts resolved in the 2026-12-04 sync.
