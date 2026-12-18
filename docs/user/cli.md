# CLI reference (`velo`)

The `velo` command runs and manages Velo servers, background services, remote access, threads, workflows, and diagnostics. Run `velo --help` or `velo <command> --help` for full flags.

See [Install Velo](./install.md#command-line) for installation instructions.

## Running and connecting

| Command                      | Description                                                                                                                      |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `velo [path]` / `velo start` | Start a foreground server and open the web app (optionally in a project directory).                                              |
| `velo serve`                 | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                     |
| `velo app [path]`            | Open a directory as a project/thread in the running desktop app.                                                                 |
| `velo up`                    | Interactive setup for remote access (T3 Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `velo connect`               | Manage T3 Connect (`velo connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).                   |
| `velo status`                | Show how other devices can reach this host (`--json`).                                                                           |
| `velo pair`                  | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                    |

## Background service and updates

| Command                 | Description                                                                                                                                                     |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `velo service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md).             |
| `velo update [version]` | Update `velo` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                                              |
| `velo install`          | Install this version as the `velo` command. To install the background service, run `velo service install`.                                                      |
| `velo uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.velo/userdata` and `service.env`, while older installs keep their existing folder). |

## Threads, projects, and workflows

| Command         | Description                                                                                                                                                                                                                |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `velo thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-t3-thread). |
| `velo project`  | Manage projects on the host (e.g. `velo project add <path> --track <folder>`).                                                                                                                                             |
| `velo workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                     |

## Environments, auth, themes, and policy

| Command            | Description                                                                                                                                                                             |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `velo environment` | Name this environment on every device (`velo environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `velo auth`        | Manage pairing codes, sessions, and T3 Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                  |
| `velo theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                     |
| `velo policy`      | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`).                                               |

## Diagnostics and maintenance

| Command              | Description                                                                                                |
| -------------------- | ---------------------------------------------------------------------------------------------------------- |
| `velo doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `velo browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `velo browser open`  | Open a URL in the thread's built-in browser or the default browser; Linux terminals use it as `BROWSER`.   |
| `velo trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `velo triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the Velo triage playbook.                  |
| `velo feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
