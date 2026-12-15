# Simulator cleanup

## Goal

Keep agent-created local iOS simulators from remaining booted after their work is finished, while protecting active work and viewers.

## Decision

Cleanup is an opt-in setting per Mac. A user chooses an idle timeout of 15, 30, 60, or 120 minutes. Memory-pressure acceleration shortens the timeout to five minutes at warning pressure and immediately at critical pressure. The setting only applies to local iOS simulators that mTalk can prove its agent opened during the current boot. Active agent sessions, queued work, viewers, tests, manually started simulators, physical devices, and remote hosts are left alone. The user can hold a device running or stop one idle device from Settings.

The implementation uses the existing device hub, thread projections, authorization scopes, and native macOS pressure reader. It deliberately does not erase simulator data or promise to prevent Apple simulator crashes.

## Upstream research

- [Discussion 36246](https://github.com/pingdotgg/t3code/discussions/36246) requests simulator cleanup.
- [PR 34175](https://github.com/pingdotgg/t3code/pull/34175) leaves devices booted when archive or delete releases a thread.
- [PR 32524](https://github.com/pingdotgg/t3code/pull/32524) releases claims when a thread settles.
- [Issue 45453](https://github.com/pingdotgg/t3code/issues/45453) reports orphaned device runners.
- [PR 46221](https://github.com/pingdotgg/t3code/pull/46221) releases idle device claims on open.
- [PR 12807](https://github.com/pingdotgg/t3code/pull/12807) covers already-off devices.

No upstream implementation matching this per-Mac, boot-owned cleanup was found during the search.

## Surfaces

The web and desktop Devices settings expose the controls. Mobile exposes the same setting in Maintenance when one compatible Mac is selected. Device cleanup state travels through the contracts and is guarded by existing settings-write and orchestration-operate scopes.
