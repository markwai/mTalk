# Fleet usage: one Limits view on every device

## Beta progress — 2026-12-15

**Status: implementation complete for the beta pass.** The final routing pin is
`9e08e0b45a5364a4358b87e8e206851e018b3cd9`, with the combined integration proof checked against
`1f126b79ad`. Workstreams delivery is tracked separately in the [Workstreams beta record](../workstreams/README.md).

- [x] Honest readings, demand-driven fleet gathering, source management, account rows, host
      selection, and machine-scoped usage state are implemented.
- [x] Routing safety proof covers exact endpoint ownership, IPv4/IPv6 sibling separation, legacy
      marker upgrades, disabled and removed sources, unreadable or failing aliases, retired key/file
      references, key rotation, badge invalidation, and omitted-login cleanup.
- [x] Ambiguous Haiku, Opus, and Sonnet lists are preserved when mTalk has no verified ownership
      marker. Hub routing warns instead of clearing them during upgrade or priority-script handoff.
- [x] Targeted proof is green: 339 routing and integration tests, 18 Chromium cases, three mobile
      handler cases, persistence coverage, seven package checks, catalogs, scoped lint/format, and
      fork checks.
- [x] Isolated Usage Limits capture and measured UI-XRay are recorded in
      [the beta evidence folder](../evidence/2026-12-15-beta/). The [Usage screenshot](../evidence/2026-12-15-beta/usage-limits-empty.png)
      shows the filters, tabs, controls, and permission gate. The [UI-XRay breakdown](../evidence/2026-12-15-beta/beta-usage-2026-12-15.html)
      records measured layout regions and owning components. It does not claim live provider data.
- [x] M2 iOS simulator pass covers Usage permission gating and the empty Limits state, with zero
      accessibility findings. Evidence is in [usage-ios-m2.png](../evidence/2026-12-15-beta/usage-ios-m2.png).
- [ ] Pre-invite gates remain: Android interaction, signed-in provider verification, real CLIProxyAPI
      behavior, and a real multi-Mac sleep/lock, host-switch, and routing cleanup pass.
- [ ] Follow-up integration: invalid settings reload must not publish decoded defaults over a saved
      local policy.

### Next steps

1. Install the beta build on the native clients and run the signed-in, real-hub and two-Mac gates.
2. Confirm the preserved-list warning and exact cleanup behavior with a priority-script handoff on
   a disposable account set.
3. Keep the current read-only fallback for ambiguous ownership until a verified marker or an
   explicit owner action makes the list safe to change.

## Problem & Goal

**Goal:** from any Mac, iPad or iPhone, the owner sees one accurate Limits view of every Claude,
Codex and Gemini account, and can see and change which Mac produces it and where each Mac reads
from, without editing a config file.

**Out of scope:** assigning other one-Mac jobs (digest, review queue, check-ins) from the app. That
is the later "fleet manager" step (README goal 4); this workstream builds the first job only.

Thread cards summarize reported limits and connected machines. The owner can change their
visibility without changing sign-in, provider access, gathering, or the order a hub routes work.

## Upstream Prior Art

Checked `upstream/main` at `1b1564225e` on 2026-12-08 after fetching upstream, plus open/closed
usage-polling and fleet PRs/issues and recent Discussions. No fleet-usage gatherer was found.

- [#31032](https://github.com/pingdotgg/t3code/pull/31032), closed unmerged: poll only while visible.
  This change keeps foreground demand and adds a single fleet gatherer.
- [#48507](https://github.com/pingdotgg/t3code/pull/48507), merged: widget presence gates and smaller
  usage queries. Preserve those widget gates; fleet updates exclude model catalogs and settings.
- [#38070](https://github.com/pingdotgg/t3code/issues/38070), open: cached usage must not be stamped
  fresh after rate limiting. Keep the owning reading’s checked time in persisted snapshots.
- Nothing merged or open adds a usage host, hub auto-detection, or a mobile screen for adding hubs.
- Dedupe across environments is being worked on per provider: t3code#48198 (Antigravity), #45253
  (Cursor), #48471 (Muse Code). Hub account rows: #34830 (two hub accounts sharing an email collapse
  into one row), #27901, #44368, #45669, #36317. We adopt these when they merge and do not rebuild them.
- Antigravity limits: #43788 reads `agy -p /usage` a different way; #46232, #48595 open.
- New places that will show limits: #45119 (sidebar preview), #45914 (Codex limits in Providers).

### Beta controls

Rechecked the public upstream main at `a7a0fe346b` and searched open and closed PRs, issues
and discussions on 2026-12-14. [#55118](https://github.com/pingdotgg/t3code/pull/55118)
covers collapsing the usage card. [#56197](https://github.com/pingdotgg/t3code/pull/56197)
covers ordering providers. [#39038](https://github.com/pingdotgg/t3code/discussions/39038)
asks for hiding rows and [#40772](https://github.com/pingdotgg/t3code/discussions/40772)
discusses provider probing. [#51882](https://github.com/pingdotgg/t3code/issues/51882) and
[#45872](https://github.com/pingdotgg/t3code/pull/45872) cover stale usage and mobile refresh
failures. [#49510](https://github.com/pingdotgg/t3code/issues/49510) concerns CLIProxy on
another machine. Keep the existing merged identities, manual refresh and device permissions.
Treat visibility as a display preference separate from permission to read data.

In **Usage → Limits → Thread cards**, choose Machines and Usage limits independently.
Hide individual Macs or accounts, pin accounts within a provider and pin providers above
others. Turn a switch back on to restore the row. The full Limits page stays available.
Refresh from a thread card or from Limits, even before the first reading. Sign in on the selected Mac if readings
are missing. Some providers show limits only on their own site. HTTP quotas are display-only.

Open **Usage → Limits → Usage sources** on web or desktop, or **Settings → Providers →
Usage sources** on mobile. Check the Mac name. **Find hubs** checks loopback ports 8318 and 8317. **Look** checks just the supplied port. Detection verifies the hub challenge and listener
owner before testing standard key files, and requires a separate Add. If a known hub does
not appear, check that the file belongs to the user running mTalk and has mode `0600`.
The standard paths are `~/.config/cliproxyapi/claude-management-key`,
`~/.config/cliproxyapi/management-key`, `/opt/homebrew/etc/cliproxyapi-management-key` and
`/usr/local/etc/cliproxyapi-management-key`. To choose a different key
or address, add a hub or HTTP source manually. Use a unique URL without userinfo, query or
fragment. New credentials require HTTPS or loopback. A legacy HTTP connection on the LAN can
keep its saved key for label and enabled edits. Switch it to HTTPS before rotating the key.
Use a unique random token. mTalk discards responses containing the token, including a match in
a label or path. Choose a label, save, then **Test**. Testing a disabled source reads it once
without publishing data or enabling it. If a hub rejects the key, automatic retries stop.
Correct the key or wait one minute and choose **Test** to try it again. Disable keeps the
configuration, Enable resumes polling, and Remove deletes the entry. Removing a file-backed
entry leaves the external file alone.

### Typed settings for scripts and agents

Use the running Mac's generated schema and config tools. The Mac needs no GitHub login for
local preferences. For example, hide the account section and keep Machines visible using
the CLI. Save the returned change id for `mtalk settings revert <change-id>`.

```sh
mtalk settings schema serverSettings.usageCard
mtalk settings get serverSettings.usageCard
mtalk settings set serverSettings.usageCard.showAccounts false
mtalk settings validate
mtalk settings changes
```

The same `serverSettings` paths work with `mtalk_config_read`, `mtalk_config_schema` and
`mtalk_config_update`. Use `validateOnly: true` to preview without applying.
`UsageCardSettings` stores `showAccounts`, `showMachines` and arrays of row IDs in
`hiddenMachines`, `hiddenProviders`, `pinnedProviders`, `hiddenAccounts` and `pinnedAccounts`.
Read the saved IDs after a UI edit. Private HTTP sources and hub logins without a shared
identity have per-Mac IDs. Pin or hide those rows again when switching Macs.
The settings RPC replaces the complete card object.

Prefer one `usageLimitSources.<id>` per request. Use simple unique IDs such as `office`.
For IDs containing dots, use the map path `usageLimitSources` and supply the ID as a JSON key.
Changes from the owner CLI or a live, local full-access thread outside plan mode apply
immediately. For example, add an anonymous HTTP endpoint from a script.

```sh
mtalk settings schema serverSettings.usageLimitSources
mtalk settings set serverSettings.usageLimitSources.office '{"kind":"http","label":"Office","url":"http://127.0.0.1:8123/quota.json","enabled":true}'
```

An HTTP endpoint can return this small version 1 response.

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "demo",
      "label": "Demo",
      "windows": [{ "id": "month", "kind": "monthly", "label": "Monthly", "usedPercent": 35 }]
    }
  ]
}
```

For a private hub or HTTP token, ask in a live local full-access thread in default interaction
mode. Use `request_secret` once with ordinary reference delivery. The owner enters the value in
the private card. Pass the returned handle directly as `secretRef`. Never paste a value into a
message, URL, script argument or settings file. The following is the typed call shape using the
handle from the card.

```ts
const input = {
  action: "update",
  scope: "serverSettings",
  path: "usageLimitSources.work",
  value: {
    kind: "cliproxy",
    label: "Work",
    url: "http://127.0.0.1:8318",
    enabled: true,
    managementKey: { secretRef },
  },
} as const;
await mtalk_config_update({ ...input, validateOnly: true });
const result = await mtalk_config_update(input);
```

The dry run validates the structure and destination without consuming or verifying the
reference. Review the address on the intended Mac. The second call consumes the reference
in the original project and applies the change. Declined, expired or used references require
a new card. Test a saved entry from the UI or the guarded `mtalk.usage.test` RPC with
`{ sourceId: "work" }`. This reports the number of accounts or an error.

To rotate, send a fresh `{ secretRef }` to `usageLimitSources.work.managementKey`.
The owner CLI can read a secret from standard input or a file using `--secret-stdin` or
`--secret-file`. Those flags import the value once. Use the `.enabled` boolean to disable
and re-enable, or `.label` to rename. Remove a source with a null entry.
Use Recent changes or `mtalk_config_changes` with `action: "revert"` and the change ID
to undo an edit. Undo checks for intervening changes. The journal stores redacted
diffs and keyed fingerprints. It cannot restore a replaced or removed secret.
Set that credential again privately.

Alternatively choose `managementKeyFile` instead of `managementKey`, with an absolute path on
the selected Mac. The file must be a regular file owned by the server user, mode `0600`, at
most 8 KiB, with one printable ASCII token and no spaces. The final path cannot be a symlink.
File selection needs filesystem read, provider management and settings write permissions.
Use a client with these permissions or a local full-access thread.
Each request reopens and checks the file, so rotation takes effect on refresh. An invalid file
blocks the request, including an otherwise anonymous HTTP request. Undo restores a path,
never earlier file contents. Source settings, file paths and credentials stay out of fleet sync.

## Mobile Usage

From a thread, open **… → Usage** to see the same account order, quota percentages and reset
countdowns as the desktop sidebar. The Limits table uses one header per provider. Each number
and its fill show the percentage used. Tap a provider to switch between accounts and pooled totals.
Tap a row for the full address, remaining quota, individual reset times, stale readings and the
reorder menu. Choose **Larger account rows** from the provider menu for more space between rows.
The provider filter applies to Limits, Cost and Tokens alongside the environment
selection. The device remembers providers and the time window. On Cost or Tokens, expand a model
for its trend and rates or switch to the hourly (24h) or daily breakdown.

Upstream [#40241](https://github.com/pingdotgg/t3code/issues/40241),
[#44073](https://github.com/pingdotgg/t3code/discussions/44073) and
[#49622](https://github.com/pingdotgg/t3code/discussions/49622) cover related Usage requests.
[Discussion #39038](https://github.com/pingdotgg/t3code/discussions/39038) covers hiding individual
rows. [Issue #49510](https://github.com/pingdotgg/t3code/issues/49510) concerns accounts on other
hosts and [#45872](https://github.com/pingdotgg/t3code/pull/45872) covers mobile refresh errors.
The pooled mobile charts in [#54133](https://github.com/pingdotgg/t3code/pull/54133) serve a
different purpose from the account rows. Keep those rows tied to the fleet host, with the same
window selection and filtering rules as desktop.

## Account ordering

Usage → Limits and the thread details Usage card share one display sort on web, desktop and mobile.
Each provider keeps its section. The first matching entry in the owner's `usageAccountOrder` ranks an
account before unmatched accounts, even when the ranked account is blocked. Ties use availability,
then the soonest future quota reset, hub priority descending, name and stable account key. This never
changes the hub's routing priority.

The list lives in the selected usage host's `settings.json`, through the existing settings RPC and
config tools. Reading fallback still uses that host's preference. With no usage host selected, one enabled Mac
saves its order locally. With several enabled Macs, choose a host to save order. Card preferences
use the first enabled Mac by stable ID until a host is selected. The editor names that Mac.
Selecting another host switches to the preferences already saved there.
Offline hosts keep their last known preference and cannot be edited until reconnected.

Entries are `{ provider, match, value }`: phase 1 writes `match: "exact"` and the existing merged row
key as `value`, preserving provider/email/workspace distinctions. `wildcard` and `regex` are accepted
but inactive, reserving the same list shape for phase 2 without adding a pattern editor now.
Web reuses dnd-kit handles, with Move up/down buttons for keyboard access. Mobile reuses the native
row menu's Move up/down pattern rather than introducing another drag implementation. Reordering
ranks only the prefix through the moved account or the previous ranked block, whichever is longer.
The remaining accounts keep floating by availability and reset. Hidden accounts, reserved patterns
and other providers' entries are preserved; Reset order clears the provider's entries.

Upstream search on 2026-12-08 found no matching account preference implementation. Related prior art:
[issue #36178](https://github.com/pingdotgg/t3code/issues/36178) reports accounts swapping on refresh;
[discussion #46162](https://github.com/pingdotgg/t3code/discussions/46162) proposes one card per account;
[discussion #32761](https://github.com/pingdotgg/t3code/discussions/32761) covers provider section order,
which remains outside this change. We keep the fork's existing card layout and provider sections.

## What the code does today

- A web or desktop client asks one connected Mac to gather usage while its page is visible and
  either focused or interacted with in the last 120 seconds, matching BackgroundPolicy foreground
  leases. Mobile demand lasts while the app is in the foreground. The saved usage host is preferred;
  failed requests fall through to other connected Macs, sequentially. With no chosen host, the
  connected Macs are tried in stable identity order.
- The gatherer asks every published Mac for its local readings through Cloudflare HTTPS and fleet
  feed tokens. It verifies identity before sending a credential, refuses redirects and backs off
  after failures. Hubs stay on loopback; neither LAN nor Tailscale endpoints are used for these pulls.
- The owning Mac coalesces requests, refreshing readings older than five minutes, or after a known
  reset (with a one-minute floor). Native reads share checked times with the Mac's provider loop;
  hub reads share freshness with its configured background interval. Requests bypass BackgroundPolicy;
  the policy still gates work a Mac starts on its own. There is no gathering timer without client
  demand. Routing recovery can make a one-off hub read after restart even with no viewer.
- Each gatherer atomically saves its last readings and reachability timestamps in its isolated state
  directory. Restarting it can immediately serve a sleeping Mac's last reading. Failed reads keep
  their original checked time; an unreachable Mac shows when it first became unreachable.
- The config snapshot carries compact usage data without model catalogs or credentials. An opted-in
  config stream sends changed fleet snapshots only. Clients add these to the freshest-wins merge,
  including a fresher direct reading. A connected Mac decides which sources still exist. A cached
  reading can only supplement the same source at the same endpoint. Sleeping Macs can still show
  their last gathered readings. Manual environment selection keeps its existing scope.
- Account cards on web and mobile list the Macs holding the account; the thread Usage card includes
  the same provenance in its details. Actions such as reset credits still require a direct connection
  to the owning Mac. Other provider and HTTP quota readings retain their existing identities.

## Decision

Reuse the existing Usage page, reader, merge and settings; add to them.

1. **Full rows.** Carry the hub's per-account state (requests, failures, status, priority, credits)
   to the account row on web, desktop and mobile. It travels as a separate optional list beside the
   existing account readings, so everything that consumes today's readings (composer panel,
   `/usage-limits`, reset times, pooled bars, widget, older apps) behaves exactly as before.
2. **Detect and add.** Find hubs looks on the chosen Mac. The same screen exists on
   mobile and acts on a chosen Mac after an explicit scan.
3. **Gemini from the Mac's own `agy` sign-in.** An opt-in switch per Mac.
4. **Usage host.** A fleet-wide choice in its own file in the config repo, which older Macs never
   touch. Mac servers sync it and push it to their connected apps. This Mac is the preferred gatherer,
   with failover to other connected Macs. It adds fleet readings to the merge without hiding other
   accounts. No client starts more than one gather request at a time.

## What users will hit

`When`: this build / no change / later / never. `Who`: user asked / agent chose / already existed.
`D#` rows are decisions; the owner said yes to each pick. Revised after review by five models; see "Review" below.

### Outcome A: every account's full state is visible (PR 1)

| #   | Action / case                                                                                                               | What happens                                                                                                                                                                                            | When       | Who             | Type        | Why                                                                                                |
| --- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | --------------- | ----------- | -------------------------------------------------------------------------------------------------- |
| A1  | Open Usage → Limits on web or desktop                                                                                       | Claude and Codex hub accounts each show: account, plan, weekly and per-model bars, requests and failures, hub status. Ordered by hub priority, then name                                                | this build | user asked      | consequence | Matches the view being replaced                                                                    |
| A2  | Same on iPhone, iPad and Android                                                                                            | Same rows; counts move under the name on narrow screens                                                                                                                                                 | this build | user asked      | consequence | "Everywhere"                                                                                       |
| A3  | Hub marks an account in error (expired sign-in, cooling down)                                                               | The account gets a row with the hub's message in red, with or without bars. Today it has no row, only a name in a notice                                                                                | this build | agent chose     | consequence | The hub reports status separately from the limits read                                             |
| A4  | Account turned off in the hub                                                                                               | Dimmed row labelled off, no bars. Today it is not shown                                                                                                                                                 | this build | agent chose     | consequence | In the view being replaced                                                                         |
| A5  | Codex account with credits                                                                                                  | Credit balance under the plan                                                                                                                                                                           | this build | user asked      | consequence | In the view being replaced                                                                         |
| A6  | Which account the hub uses first                                                                                            | Shown by order only; no "serving" label                                                                                                                                                                 | this build | agent chose     | consequence | The hub reports priority, not which account is serving                                             |
| A7  | Accounts in error or off, in pooled bars and the widget                                                                     | Not counted, as today                                                                                                                                                                                   | no change  | already existed | consequence | They are not added to the readings those totals use                                                |
| A8  | Grok accounts, HTTP quota sources, other direct sign-ins, "Manage usage" links, hidden-provider filter, tap-to-reveal email | Work as today; other providers follow Claude, Codex and Gemini                                                                                                                                          | no change  | already existed | consequence | Not part of the ask                                                                                |
| A9  | Older mTalk app connected to a newer Mac                                                                                    | Exactly today's view                                                                                                                                                                                    | no change  | already existed | consequence | New data is an optional list older apps ignore                                                     |
| A10 | Composer panel, thread details, `/usage-limits`, reset times on a rate-limited turn                                         | Same as today                                                                                                                                                                                           | no change  | already existed | consequence | They keep reading the existing account list                                                        |
| A11 | How old a reading is                                                                                                        | The original checked time stays visible. Readings older than 15 minutes are muted; a known unreachable Mac shows "unreachable since" immediately. Past-reset windows show an estimate until read again. | this build | agent chose     | consequence | Makes freshness and failed reachability explicit                                                   |
| A12 | Per-day pace history and "outside use" flags from the old view                                                              | Not shown                                                                                                                                                                                               | later      | agent chose     | consequence | Needs stored history                                                                               |
| A13 | Fix an errored account from the app (sign in again, retry)                                                                  | Not available; the row shows the error and the fix still happens in the hub                                                                                                                             | later      | user asked      | consequence | Follow-up after PR 1; needs its own plan for how sign-in runs on the hub's Mac from another device |

### Outcome B: sources are found, or pointed at, from any device (PR 1)

| #      | Action / case                                          | What happens                                                                                                                                                                              | When       | Who             | Type        | Why                                                               |
| ------ | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | --------------- | ----------- | ----------------------------------------------------------------- |
| B1     | Choose Find hubs                                       | Show verified hubs available to add                                                                                                                                                       | beta       | user asked      | decision    | No automatic probe                                                |
| **D1** | Detected hub                                           | **Pick: one click to add.** Alternative: add silently on first detection                                                                                                                  | this build | agent chose     | decision    | Adding stores a key and starts polling                            |
| B2     | Hub on another port of the same Mac                    | "Look on another port": the Mac checks that port and reads the key from the hub's own standard key locations                                                                              | this build | user asked      | consequence | "Point it to detect"                                              |
| B3     | Other address or key source                            | Add the address and choose a credential on the selected Mac                                                                                                                               | beta       | user asked      | decision    | Explicit destination                                              |
| B4     | Choose a local key file                                | Verify the file, server UID, mode and additional read grant                                                                                                                               | beta       | user asked      | decision    | Avoid granting arbitrary file reads through provider access alone |
| B5     | Wrong key, hub stopped, or hub has no accounts         | Source shows the error it shows today                                                                                                                                                     | no change  | already existed | consequence |                                                                   |
| B6     | Same screen on iPhone, iPad, Android                   | Pick a Mac, see its detected hubs, add or remove                                                                                                                                          | this build | user asked      | consequence | Mobile has no hub screen today                                    |
| B7     | Device without permission to manage providers          | Web: read-only. Mobile: the "Limited permissions" notice it shows for provider settings today                                                                                             | this build | already existed | consequence | Existing permission rule                                          |
| B8     | Remove a source                                        | Works as today on web; added on mobile. Re-adding is one click                                                                                                                            | this build | already existed | consequence | Every way in needs a way out                                      |
| B9     | Turn a source off without removing it                  | Disable, then Enable to resume                                                                                                                                                            | beta       | user asked      | decision    | Preserve the saved credential                                     |
| B9a    | Newer app managing a Mac on an older mTalk             | No detection list; address plus pasted key still works                                                                                                                                    | no change  | already existed | consequence | Detection is a new server call                                    |
| B9b    | Mac has no hubs running                                | "No hubs found on this Mac", with the manual options                                                                                                                                      | this build | agent chose     | consequence | First-run state                                                   |
| **D2** | Gemini limits                                          | **Pick: per-Mac switch "Use this Mac's own agy sign-in"**, off by default, offered in detection. Alternative: no code; sign in to Antigravity inside mTalk on each Mac                    | this build | agent chose     | decision    | Fork goal is to use the CLIs already signed in                    |
| B10    | Switch on but `agy` is signed out, too old, or missing | The message mTalk shows today for those states                                                                                                                                            | no change  | already existed | consequence |                                                                   |
| B11    | Switch turned off again                                | Back to mTalk's own Antigravity sign-in                                                                                                                                                   | this build | agent chose     | consequence | Reverse state                                                     |
| B12    | What the Gemini rows contain                           | What `agy` reports, as mTalk shows it today: Gemini weekly and 5-hour limits, plus its "Claude and GPT models" group. Rows name the Mac, not an account, because `agy` reports no account | this build | agent chose     | consequence |                                                                   |
| B13    | Same Google account on two Macs with the switch on     | Two rows, one per Mac, unless a usage host is set (then the host's)                                                                                                                       | this build | agent chose     | consequence | Nothing in `agy`'s output says they are the same account          |
| B14    | Gemini accounts held in a hub                          | Not read; noted as unread only when the hub has no readable account, as today                                                                                                             | no change  | already existed | consequence | Hub reader covers Claude, Codex, Grok                             |

### Outcome C: one Mac is the usage host, chosen from the app (PR 2)

| #      | Action / case                                                                                                                         | What happens                                                                                                                                                                                                     | When       | Who             | Type        | Why                                                                             |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | --------------- | ----------- | ------------------------------------------------------------------------------- |
| C1     | Open the fleet panel (web Settings → Environments; mobile Connections, where today the fleet list only appears under Add Environment) | The list includes this Mac, which the web panel leaves out today. Each Mac shows whether this device is connected to it, its sources when connected, and a Usage host badge on one                               | this build | user asked      | consequence | The fleet file has no liveness, so "online" can only mean "connected from here" |
| C2     | Click "Make usage host", from any device allowed to manage access                                                                     | Saved for the fleet. Apps connected to that Mac update at once; other Macs pick it up on their next fleet sync (5 minutes) and push it to their apps                                                             | this build | user asked      | consequence |                                                                                 |
| C3     | Device may not manage access                                                                                                          | Badge visible, button hidden                                                                                                                                                                                     | this build | already existed | consequence | Fleet changes already need that permission                                      |
| C3a    | Device not signed in to GitHub                                                                                                        | Web: the panel asks for sign-in, as today. Mobile: lists only the Macs it is connected to, with the host badge from them                                                                                         | this build | agent chose     | consequence | The full fleet list comes from the config repo                                  |
| C3b    | Saving the host fails (GitHub sign-in expired, repo unreachable)                                                                      | Error shown; host unchanged                                                                                                                                                                                      | this build | agent chose     | consequence |                                                                                 |
| C4     | Choose "No usage host"                                                                                                                | Clear the preference; a foreground client tries connected gatherers in stable identity order. Readings remain merged.                                                                                            | this build | agent chose     | consequence | Reverse state                                                                   |
| C5     | Preferred host connected and answering                                                                                                | It gathers each Mac’s local usage and supplies the fleet snapshot. A fresher direct reading still wins.                                                                                                          | this build | user asked      | consequence | Preference controls who gathers, not which accounts are visible                 |
| **D3** | Preferred host disconnected or a gathering request fails                                                                              | Try other connected gatherers sequentially. A sleeping source Mac keeps its persisted readings and first-unreachable time. With no gatherer reachable, keep the existing direct merge and page refresh behavior. | this build | user asked      | decision    | An asleep credential holder cannot be read elsewhere                            |
| D3a    | Fallback has no readings                                                                                                              | Existing empty Limits state; the preference notice can name an unreachable host.                                                                                                                                 | this build | agent chose     | consequence | No invented readings                                                            |
| C6     | No preference, or no fleet profile available                                                                                          | Try a connected gatherer. Without a signed-in fleet profile it can read only itself; direct readings from other connected Macs still merge.                                                                      | no change  | already existed | consequence | Local-only behavior remains useful                                              |
| C7     | Two connected Macs report different hosts                                                                                             | The more recently saved choice wins                                                                                                                                                                              | this build | agent chose     | consequence | Macs sync on separate timers                                                    |
| C8     | Environment menu on the Usage page                                                                                                    | Picking a Mac by hand overrides the host for that view                                                                                                                                                           | this build | agent chose     | consequence | Needed to check one Mac                                                         |
| C9     | Same account also signed in directly on some Mac                                                                                      | Merged into one row; the freshest reading wins, as today, so a row can be newer than the host's                                                                                                                  | no change  | already existed | consequence | Changing merge precedence is upstream work in progress                          |
| C10    | Thread on a non-host Mac                                                                                                              | The thread Usage card shows fleet readings. Composer and `/usage-limits` stay Mac-local. Routing reset lookup reads an enabled local hub once if no snapshot exists, even without a viewer                       | no change  | already existed | consequence |                                                                                 |
| C11    | Widget                                                                                                                                | Follows the host rule, retaining readings when none are connected; no "Read by" label; refreshes only while open and blanks at the existing 15-minute expiry.                                                    | this build | agent chose     | consequence | Must agree with the Limits tab                                                  |
| C12    | Two devices change the host at once                                                                                                   | The second save is retried once against the new state; last save wins                                                                                                                                            | this build | agent chose     | consequence | Today a stale write just fails                                                  |
| C13    | Older app, or older Mac, in the fleet                                                                                                 | Older Macs cannot gather; clients retain their direct readings. A live direct connection clears gathered unreachability for that Mac. Older apps do not opt in to the new fleet event.                           | no change  | already existed | consequence |                                                                                 |
| C14    | Host Mac wiped or retired                                                                                                             | Its old entry stays listed and stays host until another is picked; it behaves as unreachable (D3)                                                                                                                | this build | already existed | consequence | Fleet entries are never deleted today                                           |
| C15    | Remove a retired Mac from the fleet                                                                                                   | Not available                                                                                                                                                                                                    | later      | agent chose     | consequence | Pre-existing gap; belongs to the fleet manager                                  |
| C16    | Use a banked reset credit                                                                                                             | Send to the directly connected Mac whose hub holds it. Persisted readings alone do not offer a remote management action.                                                                                         | no change  | already existed | consequence | Reading a cache does not grant a connection                                     |
| C17    | Assign other fleet jobs from this panel                                                                                               | Not available                                                                                                                                                                                                    | later      | user asked      | consequence | Agreed: usage first                                                             |

### Outcome D: Limits reads at a glance, one card per account (PR 3)

From the owner's phone feedback on 2026-12-05: account names were initials only, the session / week /
Fable grouping was hard to read, it was unclear whether numbers meant left or used, and no phone
build could be told apart from another. The owner chose the recommended picks. The rows were then
checked against the code by four reviewers and revised; what changed is listed under the table.

Scope: Claude, Codex and Gemini on Usage → Limits, on mobile, web and desktop.

| ID  | Action / case                                                 | What happens                                                                                                                                                                                                                                       | When       | Who chose       | Type        | Why                                                                                  |
| --- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | --------------- | ----------- | ------------------------------------------------------------------------------------ |
| D1  | Open Limits                                                   | Per provider: a header, a short totals block, then one card per account                                                                                                                                                                            | this build | user asked      | decision    | "Which account do I switch to" is the question the screen answers                    |
| D2  | Totals block                                                  | One text line per pooled window the provider has today (session, week, each model week): label, "N% left", pace, and the next refill ("+N% in…"). No segments. Nothing if there is one account or no pool                                          | this build | agent chose     | consequence | Keeps every pooled total, pace and refill the old cards showed                       |
| D3  | Account card: name                                            | Full email, never masked, on the card and wherever Limits shows that account. No email: the hub name, or the provider instance's own name for an account signed in on a Mac. Two accounts under one email keep today's workspace tag               | this build | user asked      | decision    | Initials and dots did not identify an account. Replaces A8's tap-to-reveal on Limits |
| D4  | Account card: rows                                            | One row per window: label, "N% left", "resets in…", a bar filled by what is left, pace tick and pace text. Web rows gain the pace tick and text they lack today                                                                                    | this build | user asked      | decision    | Removes the left-or-used doubt                                                       |
| D5  | Account whose week is used up but whose session is not        | The session row shows 0% left and when it can be used again, as the pooled session bar does today                                                                                                                                                  | this build | agent chose     | consequence | Otherwise the card says an unusable account has quota                                |
| D6  | Account card: other facts                                     | Kept from PR 1: plan, Codex credit balance, requests and failures, status and "Full error", cooling down, "Mac · source · Checked N ago", and for a Mac sign-in the Macs it is signed in on. Uses saved order                                      | no change  | already existed | consequence |                                                                                      |
| D7  | Reset credits                                                 | Shown and used on the account card itself, on every client, with the confirm step that exists today                                                                                                                                                | this build | agent chose     | consequence | Web's only way to use a credit was the segment popover D9 removes                    |
| D8  | Account turned off in the hub                                 | Dimmed, labelled off, never any bars, even when another reading matches it                                                                                                                                                                         | this build | already existed | consequence | A4 promised it; `usageRowLimits` returns a matching reading first                    |
| D9  | Pooled segment cards for Claude, Codex and Gemini             | Gone from Limits, with the segment popover (web) and the per-window account screen (mobile) for these providers                                                                                                                                    | this build | user asked      | consequence | Follows D1, D2 and D7                                                                |
| D10 | "Restores N%", "+N%", "N% of the window left"                 | Unchanged wording. Only percentages of quota remaining say "left". One line under the title: "Bars show what is left."                                                                                                                             | this build | agent chose     | consequence | Those numbers are not quota remaining                                                |
| D11 | Gemini from `agy`                                             | One card per Mac, as today, with its windows labelled "Group · window". The provider header names no account count                                                                                                                                 | no change  | already existed | consequence | `agy` reports no account (B12)                                                       |
| D12 | Providers other than these three                              | Shown exactly as today, pooled cards included                                                                                                                                                                                                      | no change  | agent chose     | consequence | Out of scope                                                                         |
| D13 | Email elsewhere (provider settings, thread details)           | Unchanged                                                                                                                                                                                                                                          | no change  | agent chose     | consequence | Only Limits was asked about                                                          |
| D14 | Which build a phone runs                                      | Mobile builds carry their commit and build date; Settings → About shows them. A dev build shows "dev"                                                                                                                                              | this build | user asked      | decision    | Every phone build reported 0.0.1 (1). Mac builds already record both                 |
| D15 | Which build this Mac runs, from About                         | Web and desktop Settings → About show the commit and build date the Mac already records (today only under App Updates)                                                                                                                             | this build | agent chose     | consequence | One place to look on every client                                                    |
| D16 | Reading a device's build from a Mac                           | The app already sends its version on every connect and the server drops it. The server keeps the last one per device, now including the commit, and the Mac's device list shows it. A device that has not connected since this build shows nothing | this build | user asked      | decision    | Lets the owner or an agent check a phone's build without the phone                   |
| D17 | Widget, composer limit panel, thread details, `/usage-limits` | Unchanged                                                                                                                                                                                                                                          | no change  | agent chose     | consequence | Out of scope                                                                         |

Changed after the plan check: the totals block replaced a single "week left" figure (D2); the
blocked-session case was added (D5); reset credits moved onto the card because web has no account
screen (D7); the off-account rule was found to leak bars (D8); `agy` stays one card per Mac (D11);
the build stamp was narrowed because Mac builds already record their commit (D14 to D16).

## Review

Sent the goal and table, without design notes, to GPT 6.1 Sol, GPT 6.0 Astra, Claude Opus 5.5,
Claude Fable 5.2 and Gemini 4 Neon. Changes made from their findings:

- Hub status travels beside, not inside, the readings (A7, A9, A10), because adding off or errored
  accounts to the readings would change routing counts, reset times and the `/usage-limits` offer.
- The beta adds guarded key files and disabling sources (B4 and B9).
- Host propagation, permissions, clearing, disagreement and missing GitHub sign-in spelled out
  (C2, C3, C4, C6, C7). "Online" redefined (C1). Retired Macs stay listed (C14, C15).
- A gathering request can fail over; an individual hub failure preserves its old checked time and does not filter the fleet (D3).
- Gemini rows, failures and duplicates spelled out (B10 to B14).
- Grok, HTTP sources and other providers given a row (A8). Reading age shown (A11).
- Fleet panel placement and gaps today (C1, C3a), save failures (C3b), empty fallback (D3a), older
  Macs and first run in the sources screen (B9a, B9b), mobile permission notice (B7).

## Changes made while building PR 1

- **A1:** the hub's per-model numbers are not shown. They are older copies of account-wide limits with
  no reliable identity, and four attempts at choosing which to show were wrong. Rows show the account's
  own reading (for example Weekly and Weekly · Fable). An account with no current reading shows the
  hub's last dated account-level limits.
- **B1:** an added hub appears once, in the configured list. "Detected on this Mac" shows only hubs
  not yet added; looking on an added hub's port says it is already added.
- **B2:** before any key is sent, the listener must look like a hub and belong to the same OS user as
  mTalk. Detection needs the same permission as adding a source. Key files are read from the owner's
  fleet convention; the hub itself defines no standard location.
- **D2:** the switch works whether or not the Antigravity provider is enabled, and hides that Mac's
  reading from mTalk's own Antigravity sign-in while it is on.
- Two workspaces under one email get a row each, told apart by a short workspace id.

## Changes made while building PR 2

- Without GitHub sign-in on mobile, the fleet panel lists connected Macs only (C3a), using the host
  choice those Macs reported. With GitHub sign-in it can list the full published fleet. The panel
  now also lives in Connections; Add Environment remains usable.
- A gatherer with empty local hubs still gathers the other Macs. Source readability never selects
  the gatherer or filters out another Mac's account.
- Host choices keep the Mac's label as well as its identity. An unpaired or retired host can still
  be named. A disconnected Mac's last reported choice still counts; the latest save wins.
- Retained fleet snapshots remain usable after a restart. A sleeping Mac keeps its original reading
  time plus the gatherer's last-reached and first-unreachable times. No foreground client means no
  gathering requests. Widget expiry remains unchanged.
- An `agy` switch marker still suppresses that Mac's private Antigravity reading; host preference
  does not remove readings or switch markers from other Macs.
- Choosing environments by hand behaves exactly as if no host were set for that view, including
  showing a disconnected Mac's retained readings. Automatic host selection uses the same enabled
  Macs for badges, Limits and the widget, so disabled Macs' cached choices cannot disagree.
- Saving requires a connected Mac that can manage access and has a working GitHub config repo.
  Web prefers the panel's primary Mac. The saving Mac syncs once if it has not learned about the
  chosen Mac yet. Phone GitHub credentials never write the host file directly.
- A save is dated later than the record it replaces, even if the saving Mac's clock is behind.
  One conflicting write is retried; another failure is shown without changing the local choice.
  Newer saved choices survive older sync results. Clearing the host is a dated choice too.
- Mobile puts No usage host below the fleet list, labelled with the current host's name. It stays
  available for an unreachable host without attaching the action to another Mac's row. Controls
  wrap on narrow screens, and the signed-out list waits until saved credentials have loaded.
- Connect and Connect all use the full saved-environment list on this device, including disabled
  and disconnected Macs. The shared helper builds the saved-ID set; neither client pre-filters it.
  The row's connection text describes the live connection; a saved Mac does not get a Connected pill.
- The fleet rows show source names and errors; editing a source stays in the existing source screen.
  The widget keeps its existing Claude/Codex coverage, refresh behavior and expiry; it applies the
  same host choice to the readings it already displays.

## PR plan

Two PRs, merged in order. PR 1 is useful alone: with no host chosen, every device already shows the
merged view.

- **PR 1: full rows, detection, mobile sources, Gemini switch** (rows A1 to A12, B1 to B14, D1, D2). Medium.
- **PR 2: usage host and fleet panel** (rows C1 to C17, D3). Medium to large: the web panel must add this Mac and the mobile fleet list must move out of Add Environment.
- **Follow-up (owner asked 2026-12-04, not planned yet): fix an errored hub account from the app** (row A13).

Fork hygiene: new code goes in `*/mtalk/usage/`. Upstream-owned files that must change, each with a
`mtalk/FORK-CHANGELOG.md` entry: `providerUsageLimits.ts`, `cliproxyApi.ts`, `UsageLimitSources.ts`,
`packages/shared/src/usageLimits.ts`, the Usage page mount points on web and mobile, the widget
snapshot, the RPC registration files the fleet already edits, and the translation catalogs.

## Local proof

- Unit tests: hub decoding of the new fields from a recorded response; detection against a fake
  listener and key file; gatherer failover, persisted unreachable readings, request coalescing, and freshest-wins merge
  with manual overrides; fleet file write with a stale-write retry.
- Real app, web: the current isolated capture covers the Usage Limits shell, filters, tabs, controls,
  and permission gate. It uses no live provider readings. The complete live-hub row pass remains a
  pre-invite gate.
- Real app, mobile: native client verification remains a pre-invite gate.
- Host switching: two isolated dev servers on this Mac standing in for two Macs, against a scratch
  config repo; change the host from each and from the simulator.

**Left to staging:** a real second Mac asleep (D3) can only be shown with a stopped dev server
locally; confirm once on the real fleet after install.

## Changes made while building PR 3

- No product changes from Outcome D. A provider with only off/error rows keeps its header and
  cards without a totals block. The other providers retain their existing pooled views.
- Phone updates pass a fresh commit and date to Expo Constants on every build and verify the
  embedded stamp before installing, including when prebuild is skipped.
- About receives the Mac’s build stamp in the local config snapshot. About reports `dev` for source servers
  instead of borrowing the installed app’s commit. The updater keeps its previous installed-app
  fallback behavior.
- Device versions use the existing session column. There is no authorized-device list on mobile
  to extend. Older clients that omit their version preserve the last known value.
- Catalog generation also finds unrelated pre-existing fork key drift. This build keeps only the
  messages it adds and preserves the other catalogs; the full i18n check still reports that drift.
