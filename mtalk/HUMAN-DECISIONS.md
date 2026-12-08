# mTalk Upstream Sync — Human Decisions Queue

Automated upstream syncs (`vp run sync:upstream`) merge clean fixes automatically and append only genuine judgment calls (non-mechanical conflicts, ambiguous new upstream capabilities, or invariant-adjacent changes) here. Items accumulate until Mark reviews and resolves them.

## Open Decisions

- [ ] `cli-update-upstream-archive` (2026-12-08): `mtalk update` and `mtalk install` (`apps/server/src/cloud/pinnedRuntime.ts`) still default to upstream's release archives (`pingdotgg/t3code`), like the SSH fallback did. Recommendation: point them at an explicit mirror only (or disable them) until mTalk publishes its own CLI archives.

## Resolved Decisions

- [x] `ssh-official-cli-fallback` (2026-12-08): SSH setup no longer downloads upstream's CLI archive; it asks the user to install mTalk on the host unless a mirror is configured.
- [x] `remote-device-host-t3-dir` (2026-12-08): remote device hosts use `$HOME/.mtalk/device`; `check:mtalk` rejects `.t3/device` in product code.
- [x] `sync:c91e94830d` (2026-12-08): 110 merge conflicts resolved by fork-feature intent; `apps/mobile-nitro` stripped; provider compatibility gated on the synced upstream version. Per-file record in `mtalk/SYNC-REPORT.md` and the merge commit.
- [x] `sync:a542d25f85` (2026-12-04): 9 merge conflicts resolved in the 2026-12-04 sync.
