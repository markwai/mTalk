import bundledDocs from "./bundledDocs.json" with { type: "json" };
export const appDocs: Readonly<Record<string, string>> = {
  ...bundledDocs,
  "settings-chat.md": `# Settings chat
Open Your mTalk App on the machine you want to change. Ask what a setting does, inspect its schema, then use mtalk_config_update. Tools come first; mtalk settings is the CLI fallback. Never edit settings.json or a database by hand.
Reversible preferences apply immediately and return a change id. Undo with mtalk_config_changes or mtalk settings revert. Changes that run code, enable Labs, spend tokens unattended, or change the config repo wait for your approval of the exact diff. Changes expire after 15 minutes. If the config changed meanwhile, ask for a fresh diff.
The chat cannot remove tunnels, revoke sessions or pairings, sign out of Fleet, change auth or managed policy, delete projects or threads, or uninstall. Use the corresponding manual control in Settings (Sharing & access, Fleet, or managed policy) or the project's own menu.
Supervised and plan mode threads cannot write. Linked machines can read, but change this machine from a local Settings chat. Device appearance and font preferences stay on that device; use its Settings page.
Secrets never belong in chat or command arguments. Use request_secret, then a secret reference. Reads show { stored: true }. Recent changes last 30 days. Undo refuses if that setting has changed since.
CLI: mtalk settings get [scope.path], schema [scope.path], set <scope.path> <json>, validate, changes, revert <change-id> (tier 1 only). Tier 2 confirmation and undo require the owner's approval in the mTalk app prompt or Settings, never via CLI. mtalk docs [query] searches these guides. A running server is required.`,
  "remote-access.md": `# Remote access in mTalk
mTalk is local-first with zero third-party cloud relay and zero telemetry. Connect devices directly over LAN, Tailscale HTTPS, SSH, or your own Cloudflare Tunnel.
- Local Wi-Fi (LAN): Enable network access in Settings -> Sharing & access (or run mtalk up --lan), then create a pairing link or QR code (mtalk pair) to connect your phone or another desktop.
- Tailscale HTTPS: Join both devices to your tailnet with MagicDNS and HTTPS enabled, then enable Tailscale HTTPS in Settings -> Sharing & access (or mtalk serve --tailscale-serve).
- Multi-machine Fleet sync: Sign in with GitHub in Settings -> Connections to store machine metadata, routes, and synced settings in your own private mtalk-config repository.
- Session security: Treat pairing URLs and codes as passwords. Revoke sessions or pairings anytime in Settings -> Sharing & access.`,
};
