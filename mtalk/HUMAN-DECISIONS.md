# mTalk Upstream Sync — Human Decisions Queue

Automated upstream syncs (`vp run sync:upstream`) merge clean fixes automatically and append only genuine judgment calls (non-mechanical conflicts, ambiguous new upstream capabilities, or invariant-adjacent changes) here. Items accumulate until Mark reviews and resolves them.

## Open Decisions

- [ ] `ssh-official-cli-fallback` (2026-12-08): When mTalk is missing on an SSH host, `packages/ssh/src/tunnel.ts` still downloads upstream's official CLI archive (it runs with `--base-dir ~/.mtalk`). Recommendation: disable that fallback until mTalk publishes its own CLI archives.
- [ ] `remote-device-host-t3-dir` (2026-12-08): `SshDeviceHost.ts` and `sshDeviceScript.ts` use `$HOME/.t3/device` on remote device hosts, which T3 shares on a Mac that also runs it (m1). Recommendation: move it to `$HOME/.mtalk/device`.

## Resolved Decisions

- [x] `sync:c91e94830d` (2026-12-08): 110 merge conflicts resolved by fork-feature intent; `apps/mobile-nitro` stripped; provider compatibility gated on the synced upstream version. Per-file record in `mtalk/SYNC-REPORT.md` and the merge commit.
- [x] `sync:a542d25f85` (2026-12-04): 9 merge conflicts resolved in the 2026-12-04 sync.
