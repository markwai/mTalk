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

## Confirming ownership

The iOS boot route in expo-device-hub 0.26.1 runs `xcrun simctl boot <udid>` with a 120-second timeout. It accepts an already-booted device as success and returns without a separate readiness wait. For local agent cold boots, mTalk uses the same command and timeout directly so it can distinguish a successful boot from a race. Success uses the same grid stream attachment and refresh. A nonzero exit falls back to the hub without claiming ownership.

## When a simulator stays on

**Stop idle** works even with automatic cleanup off. Both paths check the same activity, ownership and hold rules. mTalk gives viewers five seconds to reconnect. When a WebRTC session has no matching close, mTalk protects that boot. An open Simulator app or test process that cannot be attributed to another device also prevents shutdown. Cleanup pauses while another iOS-capable device hub runs on the Mac, including a second local installation or an SSH host. Those viewers connect outside this server’s proxy. Taking over a device in the panel or through an agent also preserves protection for any pending work in the displaced thread.

## Restart behavior

Ownership (`deviceId`, `name`, `bootId`, `keepRunning`) is persisted to `simulator-cleanup-ownership.json` under `~/.mtalk/userdata` (never touching `statev2.sqlite`). On restart, mTalk reloads those entries when device support and agent access remain enabled, verifies each simulator offline against its saved `bootId` before starting any device hub, prunes simulators that were shut down or rebooted while mTalk was stopped, and resumes cleanup for any boot that is still running. Disabling device support or turning off agent access clears both in-memory and persisted ownership. Manually booted simulators remain outside cleanup. The normal shutdown command preserves installed apps and stored data. Any unsaved work in memory can still be lost on shutdown.

## Surfaces

The web and desktop Devices settings expose the controls. Mobile exposes the same setting in Maintenance when one compatible Mac is selected. Device cleanup state travels through the contracts and is guarded by existing settings-write and orchestration-operate scopes.
