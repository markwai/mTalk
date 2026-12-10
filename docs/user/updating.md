# Updating T3 Code

T3 Code clients and servers can run on different machines and must share a compatible orchestration protocol. When a server or provider is behind, the sidebar update button and **Settings → Environments** handle updates.

## Update everything at once

In mTalk, click the **Update** button at the bottom of the sidebar in a browser or desktop app. It checks connected Macs shortly after load and every 30 minutes, and offers app updates from `markwai/mTalk` releases alongside provider CLI updates.

- The confirmation lists each Mac's target release and provider updates. Macs with an available update that need a manual install or lack update permission are listed as skipped, as are local builds and Macs whose check failed; disconnected Macs are excluded from app updates.
- Provider updates finish first, followed by app updates on remote Macs, then **This Mac** last, including its background service when Local environment is off. App updates restart the app and any installed background service, interrupting running turns and terminals.
- Click while running to see per-machine progress. A remote Mac is marked updated only after it reconnects on the requested release. A different tag after reconnection fails the row immediately. The ten-minute restart wait begins after download and preparation finish; download and preparation have a separate 30-minute limit. The final result survives this Mac restarting, including earlier failures. Dismiss failed app rows and open Update again to check and retry.
- Source builds tagged `local-<sha>` are skipped as **local build**. To replace one with a published release, use **Settings → General → Update** on that Mac.
- **Settings → General** shows the current app version, offers a manual check, and keeps its Update button. Only one app updater can run at a time. Fleet settings manage connections; updates use the sidebar.

## Switch between Stable and Nightly

In the desktop app, change **Settings → About → Update track** to switch connected machines together.

- Moving a background service to an older Stable release requires running `t3 update --channel stable --allow-downgrade` on that host.
- A switch is blocked if the machine's database has schema changes the target track doesn't support yet. macOS desktop apps must switch on that Mac.

## Continue threads after restarts

**Settings → Maintenance → Continue threads after restarts** is enabled by default. After an update, crash, or reboot (once T3 Code starts again), supported active threads automatically resume—and threads waiting on subagents or monitors are woken and notified that background work stopped.

- Threads waiting for your approval/answer/secret—or archived, snoozed, or settled—are not auto-resumed.
- After 3 consecutive crash recoveries of an unfinished turn, the thread waits for your next message.
- Updating from V1? Read [Threads from older T3 Code versions](./thread-migration.md).

## Update a connected server manually

| Situation                           | Action                                                                                                |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Background service / desktop server | Click **Update server** in **Settings → Environments** (desktop hosts relaunch automatically).        |
| Installed `t3` CLI                  | Run `t3 update <version>` on the host (then `t3 service restart` if you declined the restart prompt). |
| `npx` server                        | Stop the server and relaunch with `npx t3@<version>` and your usual flags.                            |
| Package manager (Nix, AUR)          | Update via your package manager.                                                                      |

Each server checks npm/Homebrew/pnpm using its own local registry and proxy settings.

## Update providers

Open **Settings → Providers** and click **Update now** on individual providers or **Update all** across connected environments. Running chats keep using their current CLI until they end; new sessions and model catalogs refresh automatically. (Provider update checks in **Settings → Maintenance** must be enabled to fetch model catalog updates.)

## Mobile updates

- Update connected environments and providers from **Settings → Environments** on mobile.
- Update the mobile app via the App Store or Google Play (background over-the-air updates apply on next app switch and preserve drafts/queued messages).

## Troubleshooting

- **Version mismatch**: Update whichever side (app or server) the connection notice names.
- **Failed update**: Retry once; confirm you updated the host machine (not just the client) and that only one server owns the T3 home directory.
- **macOS Alpha → Beta**: Open `/Applications/T3 Code (Beta).app` manually and re-pin it to the Dock.
- **Desktop won't start**: Use the recovery window's **Update** button, install the linked last-working version, or **Copy details** for a bug report.
