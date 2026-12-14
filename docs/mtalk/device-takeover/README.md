# Device session takeover and orphan cleanup

## Problem & Goal

Multiple mTalk threads sharing a simulator hit `DEVICE_IN_USE` even when no other thread is actively driving it:

1. **Server-restart orphans:** `LocalDeviceHost` disables `agent-device`'s idle daemon timeout while `DeviceService` tracks live sessions only in memory, so restarting mTalk strands `t3-*` sessions on the daemon.
2. **Parent → delegated child deadlocks & PR watches:** `settleClaims` kept claims held by an ancestor thread that delegated work to the current child, or by an idle thread only sitting on `watch_pull_request`.
3. **No clean takeover path:** Taking over a busy simulator required manually overriding `--session` on the bound launcher CLI, and the Device panel offered no one-click way to release another thread's claim.

## Upstream Prior Art

- [pingdotgg/t3code#46221](https://github.com/pingdotgg/t3code/pull/46221) (merged) — added `settleClaims`, `agentClaims`, and `releaseIdleClaim` on `device_open` for idle threads.
- [pingdotgg/t3code#32862](https://github.com/pingdotgg/t3code/pull/32862) (open) — proposes a client-side **Take over** action in the Device panel and mobile viewer using `device.close`.
- [pingdotgg/t3code#45323](https://github.com/pingdotgg/t3code/pull/45323) (closed/conflicted) — released device claims on thread settlement.

## Decision

Keep per-thread `agent-device` sessions (reusing one shared session across concurrent threads corrupts `@eN` snapshot refs, foreground app state, and recordings), and integrate four server/UI improvements directly into mTalk:

1. **Orphaned daemon session reaping (`DeviceService.releaseOrphanedClaims`):** After `agentTarget` connects the host's daemon on `device_open`, list live daemon sessions via `session_list` RPC and close any `t3-*` session on that device not owned by a live tracked thread claim (leaving external non-`t3-` sessions and other devices untouched).
2. **Smarter `settleClaims`:** Automatically release claims held by an ancestor thread of a delegated child, and ignore `pull-request-watch` tasks when checking whether an idle thread still needs the device.
3. **Explicit `takeover: true` on `device_open`:** Allows an agent (when explicitly authorized by the user) to cleanly release all other threads' claims on the target device through the server instead of hacking `--session` flags on the CLI.
4. **Device panel Take over UI (web/desktop + mobile):** Show when another thread holds the active device and offer a one-click **Take over** button / menu action that closes the other thread's session via `device.close` (`shutdown: false`).

## Key Files

- `packages/contracts/src/device.ts` (`DeviceToolOpenInput.takeover`, `DeviceCloseInput.openedAt`)
- `apps/server/src/device/AgentDeviceTarget.ts` (`listAgentDeviceSessions`)
- `apps/server/src/device/DeviceHost.ts`, `LocalDeviceHost.ts`, `SshDeviceHost.ts` (`listAgentSessions`)
- `apps/server/src/device/DeviceService.ts` (`releaseOrphanedClaims`)
- `apps/server/src/mcp/toolkits/device/handlers.ts` (`settleClaims`, `ancestorThreadIds`, `device_open`)
- `packages/client-runtime/src/state/device.ts` (`otherThreadDeviceSessions`)
- `apps/web/src/components/device/DevicePanel.tsx`, `apps/mobile/src/features/devices/DevicePreviewRouteScreen.tsx`
