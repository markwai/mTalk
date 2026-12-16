# Runtime efficiency

## Problem & Goal

On macOS, mTalk accumulated multi-gigabyte memory footprints (peaking above 8 GiB across Electron renderers, GPU IOSurfaces, and retained local iOS simulators) until macOS triggered "Your system has run out of application memory."

Live profiling showed three primary mTalk-owned causes:

1. **Hidden macOS preview webviews stayed paintable at 60 fps** due to an obsolete Electron 43 workaround (`keepPaintableWhenInactive`) and a non-resolving `watchTitle` `Runtime.evaluate`, keeping the GPU process and IOSurface allocations elevated.
2. **Preview tabs stayed alive across settled and inactive threads** until app restart (three preview tabs peaked at 3.13 + 2.77 + 2.44 = 8.34 GB simultaneously).
3. **Simulator boot ownership reset on mTalk restart**, stranding agent-booted local iOS simulators (up to ~2.5 GB each) outside automatic idle cleanup.

Goal: eliminate multi-GB preview/GPU growth and post-restart simulator stranding with minimal conflict against upstream `pingdotgg/t3code`.

## Upstream Prior Art

- [`pingdotgg/t3code#53270`](https://github.com/pingdotgg/t3code/pull/53270) (`cfdceea152`, **merged**): removes `keepPaintableWhenInactive` on Electron 44+ and fixes `watchTitle` so hidden previews stop drawing (GPU per hidden guest 15.4% → 0.17%). **Adopted directly via clean cherry-pick.**
- [`pingdotgg/t3code#53581`](https://github.com/pingdotgg/t3code/pull/53581) (**open**): closes preview tabs when a thread settles. **Adapted with non-blocking forked close and pre-close revalidation** so slow page unloads cannot stall the serial settlement stream or settle scripts, and rapid unsettle/pin cannot close an active preview.
- [`pingdotgg/t3code#15579`](https://github.com/pingdotgg/t3code/issues/15579) (**open**): hidden preview tabs across threads stay alive until restart. **Addressed for human-opened desktop tabs via 30-minute idle webview hibernation.**
- [`pingdotgg/t3code#54326`](https://github.com/pingdotgg/t3code/pull/54326), [`#56509`](https://github.com/pingdotgg/t3code/pull/56509) (`PortScanner` idle pause / unread scan skip), [`#54328`](https://github.com/pingdotgg/t3code/pull/54328) (`getLocalEnvironmentBootstraps` poll/trace reduction), [`#56693`](https://github.com/pingdotgg/t3code/pull/56693) (Codex `unloadThread` loop), and [`#55323`](https://github.com/pingdotgg/t3code/pull/55323) (macOS >8 GiB memory attribution): **already merged in `upstream/main`**, deferred to the normal upstream sync to avoid double conflict resolution.

## Options Considered

1. **Custom server-aware hibernation for both human and agent (`serverDriven`) tabs** — Rejected for v1: detaching a `serverDriven` guest drops `ServerBrowser.tabs`, breaks agent calls omitting `tabId`, and permanently degrades to headless Chromium (`markHeadless`) if wake exceeds `DESKTOP_ATTACH_TIMEOUT` (10 s).
2. **Human-opened (`!serverDriven`) local webview hibernation** — Selected: keeps server session metadata and desktop `PreviewTabState` (`zoomFactor`, `audioMuted`, `colorScheme`, `navStatus`, `favicon`) intact, unmounts only the `<webview>` element after 30 minutes hidden, and reloads the latest URL on revisit.
3. **Manual "Stop unowned idle simulator" UI vs. persisted boot ownership** — Selected persisted ownership: stores `{ deviceId, name, bootId, keepRunning }` in a small fork-only JSON file (`~/.mtalk/userdata/simulator-cleanup-ownership.json`, zero `statev2.sqlite` migration, zero UI/contract churn), verifies stale boots offline before starting any hub, and keeps manually booted simulators untouched.

## Decision & Implementation

1. **Hidden macOS preview throttling (`#53270`):** Cherry-picked `cfdceea152` cleanly across `CdpRelay.ts`, `ServerBrowser.ts`, `HostedBrowserWebview.tsx`, and `hostedBrowserWebviewStyle.ts`.
2. **Close previews on thread settlement (`apps/server/src/orchestration-v2/ThreadSettlementService.ts`):** Runs before the `settledAt === null` early return (covering non-worktree threads), forks into `previewCloseRuns` (`FiberSet`) so slow page unloads never block the serial event stream or settle scripts, and rechecks `settledOverride === "settled"` right before `previews.close({ threadId })`.
3. **Idle webview hibernation (`packages/contracts/src/ipc.ts`, `apps/desktop/src/preview/Manager.ts`, `apps/web/src/browser/HostedBrowserWebview.tsx`):** After 30 minutes hidden, `HostedBrowserWebview` asks main-process `PreviewManager.suspendTab(tabId)` to atomically check all holds (`serverTab`, PiP, audible, capturing, recording, pick/annotate, DevTools, loading, open popups, active downloads) under `withTabLifecycleLock`. When eligible, desktop detaches the guest without deleting `PreviewTabState` and returns `resumeUrl`; the renderer unmounts `<webview>` without releasing the desktop tab lease, and wakes cleanly at `resumeUrl` when shown again. Incognito and `serverDriven` tabs are excluded.
4. **Persisted simulator boot ownership (`apps/server/src/mtalk/simulatorCleanup.ts`, `apps/server/src/device/DeviceService.ts`):** Persists owned local iOS simulator `{ deviceId, name, bootId, keepRunning }` to `~/.mtalk/userdata/simulator-cleanup-ownership.json` via atomic write/rename, prunes ended/rebooted boots offline on sweep without starting `expo-device-hub`, and lazily wakes agent readiness only when a persisted boot is confirmed alive and eligible for cleanup.
