# mTalk Upstream Sync — Human Decisions Queue

Automated upstream syncs (`vp run sync:upstream`) merge clean fixes automatically and append only genuine judgment calls (non-mechanical conflicts, ambiguous new upstream capabilities, or invariant-adjacent changes) here. Items accumulate until Mark reviews and resolves them.

## Open Decisions

- [ ] `cli-update-upstream-archive` (2026-12-08): `mtalk update` (`apps/server/src/cli/update.ts`) and the service boot (`apps/server/src/cloud/bootService.ts`) still download upstream's release archives (`pingdotgg/t3code`) through `cloud/pinnedRuntime.ts`, as the SSH fallback did. Related: `cloud/serviceLauncherClient.ts` `repointLaunchers` still looks for a launcher named `t3`, so after a service-driven update the `mtalk` launcher would keep pointing at the old runtime. Recommendation: require an explicit mirror (or disable `mtalk update`) until mTalk publishes its own CLI archives, and fix the launcher name in the same change.

## Resolved Decisions

- [x] `sync:763633210e` (2026-12-09): 302 upstream commits; 31 code conflicts resolved by fork-feature intent. Earlier sync decisions reconfirmed by Mark (strip `apps/mobile-nitro`, Antigravity PATH rules, no upstream CLI over SSH, `upstreamVersion` bump, linked environments on, Guest links hidden, keep fork-carrying tests). Upstream beta thread groups adopted, off by default. Also arrived: desktop pop-out thread windows (Labs, off) and View → Use Custom Frontend…, kept with mTalk's key folder and without T3 Tools' legal copy (pending Mark's keep-or-hide call).
- [x] `ssh-official-cli-fallback` (2026-12-08): SSH setup no longer downloads upstream's CLI archive; it asks the user to install mTalk on the host unless a mirror is configured.
- [x] `remote-device-host-t3-dir` (2026-12-08): remote device hosts use `$HOME/.mtalk/device`; `check:mtalk` rejects `.t3/device` in product code.
- [x] `sync:c91e94830d` (2026-12-08): 110 merge conflicts resolved by fork-feature intent; `apps/mobile-nitro` stripped; provider compatibility gated on the synced upstream version. Per-file record in `mtalk/SYNC-REPORT.md` and the merge commit.
- [x] `sync:a542d25f85` (2026-12-04): 9 merge conflicts resolved in the 2026-12-04 sync.
