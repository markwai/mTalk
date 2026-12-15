# Hub Routing Priority in mTalk

Status: **Landed on `main` (Dec 10, 2026) — live multi-Mac / CLIProxyAPI check pending after app update.**

## Problem & Goal

**Goal:** From web, desktop, or mobile, the owner configures one fleet-wide routing policy for their Macs' local CLIProxyAPI hubs—ordered account-group tiers (e.g., `mark*` ahead of `dev*`/`sumanyu*`), automatic soonest-weekly-reset ranking, best-effort Codex credit avoidance, and optional Claude Fable reservation—sees each account's live routing priority and Fable-reserve state, and retires `~/.agent-config`'s scheduled `cliproxy-priority` ranking/keeping jobs.

**Out of scope:** Creating, installing, or running CLIProxyAPI hubs; creating hub management keys (`make_key` stays in `~/.agent-config`); automatically disabling `RETIRED` accounts across hubs; routing non-loopback / remote hubs; changing hub `routing.strategy` (`fill-first`/`round-robin`) or per-account weights; hard Codex spend blocking (ranking only reorders accounts); agent/MCP editing of the fleet routing file (`later`); auto-detecting `codex-management-key` via blind sequential probing (would cross CLIProxyAPI's 5-bad-key IP ban); activating `usageAccountOrder` display-order wildcards (`later`).

## Upstream Prior Art

Checked `pingdotgg/t3code` PRs, issues, and Discussions on 2026-12-10: no upstream work manages CLIProxyAPI routing priority or account exclusions. Related read-only usage/fallback items:

- [#52404](https://github.com/pingdotgg/t3code/pull/52404) (open): back off rate-limited CLIProxy hub accounts after HTTP 429.
- [#50985](https://github.com/pingdotgg/t3code/pull/50985) (open): trigger fallback model when CLIProxy hub pool is exhausted.
- [#48330](https://github.com/pingdotgg/t3code/issues/48330) (open): fallback models with hub usage limits.

## Beta routing controls

From Usage sources choose a hub and open Hub routing. New installations start with routing
and Fable reserve off, empty tiers and both exhaustion thresholds at 100%. A saved policy
without `rules` keeps the earlier defaults of 75% reserve, 100% Claude and 99% Codex.
A save from an older client preserves the existing rules on an updated server. Update all
routing Macs before relying on custom rules because old engines only understand fixed thresholds.

The authorized app calls `mtalk.usage.hubRouting.save` with `HubRoutingSaveInput`. For example,
this policy leaves automation off until the owner enables it.

```json
{
  "enabled": false,
  "tiers": { "claude": [], "codex": [] },
  "fableReserve": false,
  "rules": {
    "reserveAt": 75,
    "claudeOutAt": 100,
    "codexOutAt": 100,
    "excludedModels": ["*haiku*", "*opus*", "*sonnet*"]
  }
}
```

Thresholds are whole percentages, 1 through 100, with reserve below the Claude threshold.
Exclusions apply only while reserving and another login can serve other models. Choose patterns
that leave Fable available. mTalk can reserve a login with an empty exclusion list. It
records each reservation, including the default three patterns, using a fingerprint of the
login and resolved credential file path. A change to the login, file or list ends the claim.
A manual list matching the default patterns alone never grants ownership.

Older installations stored only a hub marker. At the original URL, an unpaused marker
recognizes the old three-pattern list on the first listing with file-backed Claude logins.
mTalk retries an empty listing and defers unreadable files until it can check them. A login
omitted from a nonempty listing has no older file record to recover. Check any such login
manually. An older marker cannot follow a host change by itself. If two listeners
share a port, an old `localhost` URL cannot tell us which one it reached before the upgrade.
Check the reservations on both hubs before changing that address.

For duplicate prevention, `localhost`, `127.0.0.1` and `[::1]` count as one address. For cleanup
they are separate. Changing between them carries over a reservation only when the replacement
reports the same login, resolved file and exact exclusions on the same scheme, port and path.
Otherwise mTalk attempts cleanup at the original address with its own credential. With separate
IPv4 and IPv6 listeners, use the explicit address of the intended hub. A `localhost` connection
can reach either listener. The badge follows the specific configured endpoint.

A disabled login can still be listed,
so cleanup waits until it is enabled. If the login disappears from the listing, mTalk
remembers its fingerprint without continuing to poll a disabled or removed source for it.
If it returns during active routing, the login and exact list must match again.
If you remove a source before cleanup and restart mTalk, restore the source and a valid
credential to finish cleanup. The record contains no key.
If the Mac crashes between a successful hub change and saving the local record, inspect the
login on the hub. mTalk leaves unverified exclusions alone.
Ranking cannot enforce a spending cap. Use the app or
a client authorized for provider management and settings writes. General settings tools cannot
write a routing policy, run routing or edit the fleet file.

Only `127.0.0.1`, `localhost` and `[::1]` are eligible for routing. Other addresses in
`127.0.0.0/8` can belong to different listeners on the same port. The ownership check
cannot verify those listeners, so mTalk leaves them read-only for routing.
A second state directory has a separate ownership file and could race the installed server.
Safe support would need a single writer lease shared across installations. For a remote HTTPS
or Tailscale endpoint, transport identity cannot establish the listener UID or ownership of a
credential file on another host. Route from the hub's own Mac. Keep the existing isolated-server,
loopback and same-user gates. See the [usage research](../fleet-usage/README.md#beta-controls).

## Signed-off Decisions & "What Users Will Hit"

Revised after a 5-model pre-ask council check (GPT 6.1 Sol, GPT 6.0 Astra, Claude Opus 5.5, Claude Fable 5.2, Gemini 4 Neon) and signed off by Mark on 2026-12-10.

### Outcome A: Configure fleet-wide routing rules & see live state

| #      | Action / case                        | What happens                                                                                                                                                                                                                                                                                                                                   | When       | Who         | Type        |
| ------ | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ----------- | ----------- |
| **D1** | Where routing policy lives & syncs   | `hub-routing.json` in the fleet GitHub config repo (`<user>/mtalk-config`, same pattern as `usage-host.json`), cached in `mtalk-profile.json` for offline execution; editing requires GitHub connectivity when a fleet repo is configured (local fallback if none), plus a per-Mac pause toggle in `ServerSettings` (`mtalkHubRoutingPaused`). | this build | user asked  | decision    |
| **D2** | Where the UI lives                   | A **Hub routing** section in Usage → Limits → Usage sources (web/desktop) and Settings → Providers → Usage sources (mobile), plus live Priority #, matched tier, and "Kept for Fable" badges + "Run routing now" in Hub Accounts, and a "Kept for Fable" badge on Usage → Limits cards. `usageAccountOrder` stays independent.                 | this build | user asked  | decision    |
| A1     | Tier rule format, matching & preview | Per-provider ordered case-insensitive glob lists for `claude` and `codex` (matches email local part, full email when containing `@`, or credential name/workspace tag), with an implicit final "Other accounts" tier. Editor previews live matched accounts per pattern and warns on zero-match patterns.                                      | this build | user asked  | consequence |
| A2     | Live routing state & convergence     | Hub Accounts shows each account's live priority, matched tier, Kept-for-Fable badge, last run time, applied policy revision per Mac, and last error, and refreshes when background passes update that hub.                                                                                                                                     | this build | agent chose | consequence |
| A3     | Permissions & older Macs             | Editing rules or running routing requires provider-management + settings-write permissions (same gate as Hub Accounts). Read-only devices see rules and badges without edit actions. Newer app hides routing controls on older Macs behind `mtalkHubRouting`.                                                                                  | this build | agent chose | consequence |
| A4     | Agent / MCP editing                  | Not offered in this build (UI only).                                                                                                                                                                                                                                                                                                           | later      | agent chose | consequence |

### Outcome B: Automatic hub routing engine

| #      | Action / case                         | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | When       | Who             | Type        |
| ------ | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | --------------- | ----------- |
| **D3** | Tier order vs soonest-weekly-reset    | **Availability first (`claude < 100%`, `codex < 99%`), then account tier (`mark*` before `dev*`/`sumanyu*`), then soonest weekly reset within each tier** (active weekly window soonest reset → no window running → current priority → credential name). Exhausted logins always sort below available logins of every tier.                                                                                                                                                                                                           | this build | user asked      | decision    |
| **D4** | Claude Fable reservation (75% weekly) | Original policy with 75% weekly threshold and `NOT_FABLE = ["*haiku*", "*opus*", "*sonnet*"]`. Reads only the non-secret `excluded_models` field from local `source === "file"` credentials and modifies only `[]` or exact `NOT_FABLE` lists so custom exclusions are never touched. Reserves a login at ≥75% weekly use with Fable left only while at least one non-reserved enabled Claude login on that hub (including overflow tiers) can serve non-Fable models (ignoring Fable-only cooldowns and cooldowns ending within 5m). | this build | user asked      | decision    |
| B1     | Codex credit avoidance (best-effort)  | Codex logins at ≥99% weekly use sort below available logins. If every Codex login is ≥99% (or crosses 99% between 30m passes), fill-first still routes to the top login and spends credits.                                                                                                                                                                                                                                                                                                                                           | this build | already existed | consequence |
| B2     | Dedicated wall-clock schedule & wakes | Wired inside `UsageLimitSources` with suspend-only wall-clock timers (not gated by foreground leases, screen lock, or battery-saver interval) plus wake trigger (`HostPowerMonitor`). 5m quick loopback check (unkeeps Fable if no spare); 30m full pass + policy save + synced `hub-routing.json` change + Hub Accounts change + "Run now". Also triggers quick unkeep immediately when a Claude thread hits a hub usage limit (`UsageLimitResetFallback.resetAt`).                                                                  | this build | agent chose     | consequence |
| B3     | Non-blocking reads & write safety     | Checks per-account `usageLimits.checkedAt` (not source `lastRefreshAt`). Live reads run outside `refreshLock`; takes `refreshLock` only for `PATCH /v0/management/auth-files/fields` (on change only) + `changed(id)` re-read. Aligns shared Claude weekly parser (`limits[weekly_all]` with `seven_day` fallback) and decodes `model_quotas` headers. Uses positive descending priorities (`1000 - 10 * i`, ≥ 1) and warns if an unrouted entry outranks routed logins.                                                              | this build | agent chose     | consequence |
| B4     | Local loopback hubs & single-writer   | Routes only enabled locally owned loopback hubs (fixing `[::1]` in `listenerOwnership.ts` and deduplicating same-endpoint sources). Skips routing in isolated dev servers unless explicitly opted in. Remote hubs show "Not routed here (remote hub)" with "Run now" hidden.                                                                                                                                                                                                                                                          | this build | agent chose     | consequence |
| B5     | Eligible accounts & pause/off cleanup | Routes only configurable file-backed `claude` and `codex` logins (`!runtime_only && source === "file" && !oauth_provider && !disabled`). Pausing routing on a Mac, turning Fable reservation off, or disabling/removing a hub source releases any `NOT_FABLE` keeps on that hub.                                                                                                                                                                                                                                                      | this build | agent chose     | consequence |

### Outcome C: Rollout & retiring `~/.agent-config`'s `cliproxy-priority` jobs

| #      | Action / case                | What happens                                                                                                                                                                                                                                                                                                                                                                                                                              | When       | Who         | Type        |
| ------ | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ----------- | ----------- |
| **D5** | Handoff & retirement         | After each successful pass on a hub (never on 401/error), mTalk writes a per-port ownership marker in `~/.mtalk/userdata/hub-routing-owners.json` (with `paused: true` when paused, removed when source disabled/removed). `~/.agent-config`'s `cliproxy-priority.py` runs in maintenance-only mode (`make_key` + `RETIRED`, zero priority/exclusion writes) for claimed hubs, and `cliproxy-priority-quick` is disabled in `fleet.json`. | this build | user asked  | decision    |
| C1     | Script library & maintenance | Keep `cliproxy-priority.py` as a library module for `cliproxy-watchdog.py`, `cliproxy-usage.py`, and `cliproxy-claude-version.py`, and keep `make_key` + `RETIRED` running in `~/.agent-config`.                                                                                                                                                                                                                                          | this build | agent chose | consequence |
| C2     | Display-order wildcards      | `usageAccountOrder` phase 2 stays independent and deferred.                                                                                                                                                                                                                                                                                                                                                                               | later      | agent chose | consequence |
