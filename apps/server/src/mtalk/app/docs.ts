import bundledDocs from "./bundledDocs.json" with { type: "json" };
export const appDocs: Readonly<Record<string, string>> = {
  ...bundledDocs,
  "settings-chat.md": `# Settings chat
Open Your mTalk App on the machine you want to change. Ask what a setting does, inspect its schema, then use mtalk_config_update. Tools come first; mtalk settings is the CLI equivalent. Never edit settings.json or a database by hand.
Any schema-valid change to serverSettings, keybindings, mcpServers, or fleetProfile applies immediately and returns a change id. Undo with mtalk_config_changes (action revert) or mtalk settings revert <change-id>. Recent changes last 30 days. Undo refuses if that setting has changed since, or if undoing would need previous secret values that are not kept in the journal.
Config writes require a live full-access thread outside plan mode or the owner CLI. Linked machines can read, but change this machine from a local full-access thread or CLI. Device appearance and font preferences stay on that device; use its Settings page.
Secrets are kept in mTalk's owner-only (0600) secret store and never written to settings.json, the undo journal, or the config repo. Reads and diffs always show { stored: true }. In chat, prefer request_secret and pass { secretRef, prefix? } (or a vault { provider, reference }, or { stored: true } to keep an existing secret). In the CLI, pass --secret-file <subpath=file> or --secret-stdin <subpath> so keys stay out of argv and shell history.
Usage hubs (CLIProxyAPI / HTTP quota sources) live in serverSettings.usageLimitSources and under Usage → Limits → Usage sources on web and desktop, or Settings → Providers → Usage sources on mobile. Use validateOnly before applying. For a private key, pass the one-use request_secret result as { secretRef } to usageLimitSources.<id>.managementKey. Undo cannot recover a replaced or removed key.
CLI: mtalk settings get [scope.path], schema [scope.path], set <scope.path> [json] [--secret-file <subpath=file>] [--secret-stdin <subpath>] [--validate-only], validate, changes, revert <change-id>. mtalk docs [query] searches these guides. A running server is required.`,
  "remote-access.md": `# Remote access in mTalk
mTalk is local-first with zero third-party cloud relay and zero telemetry. Connect devices directly over LAN, Tailscale HTTPS, SSH, or your own Cloudflare Tunnel.
- Local Wi-Fi (LAN): Enable network access in Settings -> Sharing & access (or run mtalk up --lan), then create a pairing link or QR code (mtalk pair) to connect your phone or another desktop.
- Tailscale HTTPS: Join both devices to your tailnet with MagicDNS and HTTPS enabled, then enable Tailscale HTTPS in Settings -> Sharing & access (or mtalk serve --tailscale-serve).
- Multi-machine Fleet sync: Sign in with GitHub in Settings -> Connections to store machine metadata, routes, and synced settings in your own private mtalk-config repository.
- Session security: Treat pairing URLs and codes as passwords. Revoke sessions or pairings anytime in Settings -> Sharing & access.`,
};
