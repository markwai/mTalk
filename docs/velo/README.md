# Velo Project Docs

This directory holds Velo-specific workstream docs—separate from upstream's `docs/internals/`, `docs/operations/`, and `docs/user/` so upstream merges stay conflict-free.

For overall fork goals, invariants, and commands, see the root [README.md](../../README.md).

## Workstreams

Each initiative gets its own folder (`docs/velo/<workstream>/`) capturing the problem, paths considered, the decision we landed on, and what was built.

| Workstream                                                         | Status                         | Summary                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------ | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [onboarding](onboarding/README.md)                                 | Built                          | Streamlined first-run sign-in (0-step fast path when Claude/Codex is already ready, focused account picker landing on `NoProjectsHero`, and a dismissible optional sidebar card for fleet, project import, and `velo` PATH).                                                          |
| [brand](brand/README.md)                                           | Shipped                        | The app is Velo, with the painted raptor-track icon in Tide's watercolour style: the names and marks we dropped, how to repaint it, and [every identifier the rename changed](brand/RENAME.md) with what still reads the old one.                                                     |
| [voice-clip-stt](voice-clip-stt/README.md)                         | Built                          | Send voice clips from Desktop/Web and iOS on any model with zero client-side STT; the destination machine auto-downloads Parakeet if needed, transcribes on a durable queue, and delivers the transcript to the agent with Retry on failure.                                          |
| [runtime-efficiency](runtime-efficiency/README.md)                 | Built                          | Cherry-picked `#53270` hidden macOS preview throttling, forked non-blocking preview closure on thread settlement, 30-minute idle `<webview>` hibernation for hidden human-opened desktop tabs, and persisted iOS simulator boot ownership across restarts.                            |
| [split-updater](split-updater/README.md)                           | Built                          | Phase 0 macOS zero-window/asset fixes plus Phase 1 combined `server+web` app-code overlay updates under `~/.mtalk/overlays/` with multi-DB trial rollback, active-turn refusal, and smart local `vp run update:mac`.                                                                  |
| [usage-accounts-table](usage-accounts-table/README.md)             | Landed                         | Compact sortable Usage & Accounts table with inline Hubs & Routing, `/regex/` tier matching, per-account capability probing (models, speed tiers, cyber/Daybreak access), and simplified Providers settings.                                                                          |
| [mobile-project-icons](mobile-project-icons/README.md)             | Built                          | Choose a Lucide icon, emoji or monogram in iOS project settings and see it in project lists and thread chips.                                                                                                                                                                         |
| [fleet-communication](fleet-communication/README.md)               | Built                          | Private repo selection, removal on wake, shared feed credentials, search fallback and local fleet logs for bug reports.                                                                                                                                                               |
| [settings-layout](settings-layout/README.md)                       | Built                          | Shared web and desktop Settings layout for device preferences, project import and fleet controls.                                                                                                                                                                                     |
| [seamless-handoff](seamless-handoff/README.md)                     | Shipped                        | Move `No project` (with small scratch files) and non-Git threads across machines, auto-clone missing Git repos on handoff into a configurable per-machine clone folder (default `~/mTalk`), and land busy/diverged branches on `moved/<branch>-<id4>`.                                |
| [fleet-settings-sync](fleet-settings-sync/README.md)               | Landed                         | Two-tier server settings model (Fleet-synced by default via `fleet-settings.json` + peer poke-and-pull, with explicit server-enforced per-Mac `Local only ×` overrides, vs. strictly Local only keys) across web, desktop, and mobile.                                                |
| [duo-rail](duo-rail/README.md)                                     | Built                          | On a folded iPhone Duo, the clock and battery follow the thread rail as it hides and returns, with a Fit to screen / Expand toggle in the rail.                                                                                                                                       |
| [simulator-cleanup](simulator-cleanup/README.md)                   | Built                          | Opt-in idle cleanup for agent-owned local iOS simulators with memory-pressure acceleration and user holds.                                                                                                                                                                            |
| [device-takeover](device-takeover/README.md)                       | Built                          | Reaps orphaned `t3-*` daemon sessions on `device_open`, releases ancestor and PR-watching thread claims automatically, adds opt-in `takeover: true`, and adds a Device panel Take over action on web/desktop and mobile.                                                              |
| [fleet-machines](fleet-machines/README.md)                         | Landed; mobile unseen          | Collapsible Machines section in the web/desktop thread details header card showing CPU, memory, disk and free space for every enabled machine (coloured on host-reported strain), plus one-line readings in the mobile Connections fleet list.                                        |
| [workstreams](workstreams/README.md)                               | Shipped                        | **Pods** (Workstreams v2): built directly on upstream Thread Groups (`Threads \| Pods` switcher on web/desktop & mobile Chats), with Tier-1/Tier-2 auto-grouping, Settings → Pods, and a top-level Pod Orchestrator chat (`pod-orch:<groupId>`) with live per-turn context injection. |
| [remote-environments](remote-environments/README.md)               | Shipped                        | Zero-server mixed-network remote access via per-Mac Cloudflare Tunnels (`cloudflared`), local-first + Private GitHub Config Repo (`<user>/mtalk-config`) sync, and multi-route LAN/Tailscale/HTTPS failover.                                                                          |
| [usage-limit-recovery](usage-limit-recovery/README.md)             | Shipped                        | Limited threads get a reset time from the hub's account cooldowns, or a growing backoff, so Auto-resume picks them back up.                                                                                                                                                           |
| [ios-multi-window](ios-multi-window/README.md)                     | In progress                    | Multiple windows on iPad and the unfolded iPhone Duo: adopt upstream t3code#35363 as the base, plus "Open in New Window" for a thread and per-window restore in v1.                                                                                                                   |
| [codex-fleet](codex-fleet/README.md)                               | Built                          | Choose Macs per verified CLIProxy Codex account, then sign in separately on each local or remote hub.                                                                                                                                                                                 |
| [hub-accounts](hub-accounts/README.md)                             | Built; app proof pending       | Manage a hub’s accounts from web, desktop and mobile, with Mac-owned sign-in sessions and safe single-account operations.                                                                                                                                                             |
| [hub-routing](hub-routing/README.md)                               | Landed; live hub check pending | Fleet-wide CLIProxyAPI routing priority tiers, soonest-weekly-reset ranking, Codex credit avoidance, and Claude Fable reservation managed from mTalk across web, desktop, and mobile.                                                                                                 |
| [fleet-usage](fleet-usage/README.md)                               | Shipped                        | One Limits view of every Claude, Codex and Gemini account on every device: full hub account rows, hub detection, sources on mobile, then a usage host chosen from a fleet panel. First step of the graphical fleet manager.                                                           |
| [no-project-everywhere](no-project-everywhere/README.md)           | Shipped                        | No project threads on every connected machine: the server searches for a scratch folder outside any Git work tree instead of turning No project off, and mobile and web list every connected machine.                                                                                 |
| [ios-parakeet-dictation](ios-parakeet-dictation/README.md)         | Shipped                        | On-device Parakeet v3 dictation on iPhone and iPad through FluidAudio (CoreML), chosen under Settings → Voice → "Method on this device", plus a mic button that never disappears from the composer and explains itself when voice can't be used.                                      |
| [fleet-autolink](fleet-autolink/README.md)                         | Shipped                        | Every fleet Mac links itself to the others (no manual linking), only mTalk's GitHub app tokens are trusted, a Mac can be removed from any device, and fleet search always has a host.                                                                                                 |
| [composer-machine-selector](composer-machine-selector/README.md)   | In progress                    | Change a started thread's machine from a chip beside the composer's model picker, on every client: the pick is held until the next message, then the thread moves and the message runs there. Web, desktop and mobile built.                                                          |
| [sub-apps](sub-apps/README.md)                                     | Exploring                      | Small tools described once in the config repo and shown on every device without a new build. Options and open decisions only; nothing built.                                                                                                                                          |
| [project-parity](project-parity/README.md)                         | Shipped                        | Settings → Projects shows which machines have each project, on web, desktop and phone, and adds a missing project to a machine with the tracked clone. Agents get the same through the fleet tools.                                                                                   |
| [review-gate-queue](review-gate-queue/README.md)                   | iPad simulator tested          | Fleet-backed authored SignalSpace PR queue in mobile Pull requests with conservative head matching and Slack-ready clipboard links.                                                                                                                                                   |
| [provider-overload-recovery](provider-overload-recovery/README.md) | In progress                    | Durable, per-machine overnight retries for exhausted provider overloads, with web/mobile controls and a capped backoff.                                                                                                                                                               |
| [feedback-inbox](feedback-inbox/README.md)                         | Not deployed                   | Cloudflare Workers feedback inbox with persisted one-hour quota and SQLite Durable Object deduplication.                                                                                                                                                                              |

### Recommended Workstream Layout

For a workstream folder `docs/velo/<workstream>/README.md` (or split files if a workstream grows):

1. **Problem & Goal** — What friction we're solving and what "good" looks like.
2. **Upstream Prior Art** — What `pingdotgg/t3code` already has or is working on (see [Research upstream first](#research-upstream-first)), with links and status.
3. **Options Considered** — Every concrete path evaluated (e.g. Tailscale, SSH, LAN, etc.), with trade-offs and constraints.
4. **Decision** — The path we landed on and why.
5. **Implementation** — What was built, key files/entry points, and any follow-ups.

### Research upstream first

Before designing anything, search upstream for prior work. Upstream ships fast, and an open PR or discussion often has a working implementation, known bugs from reviewers, and device testing we'd otherwise redo.

```sh
gh pr list -R pingdotgg/t3code --state all --search "<keywords>" --limit 30
gh issue list -R pingdotgg/t3code --state all --search "<keywords>" --limit 30
gh search prs --repo pingdotgg/t3code "<keywords>"           # also matches PR bodies
gh pr view <n> -R pingdotgg/t3code --comments                 # reviewer findings, test reports
gh pr diff <n> -R pingdotgg/t3code
git log upstream/main --oneline -i --grep "<keyword>"         # already merged? (git fetch upstream first)
```

Also check GitHub Discussions (Ideas) on `pingdotgg/t3code`. In the workstream doc, record what you found, its status (merged / open / closed and why), and whether we adopt it, adapt it, or build our own. Prefer adopting an upstream PR over a parallel fork-only build: it keeps `sync:upstream` clean.

Once a workstream ships, update the table above and—if it changes top-level goals, invariants, or commands—the root [README.md](../../README.md).

## Fork-Only Code Layout (Zero-Conflict Zone)

Keep mTalk-specific code in dedicated directories with minimal registration hooks in upstream files:

- `docs/velo/` — Workstream design/decision docs
- `scripts/velo/` — Invariant guard (`invariants.ts`), strip script (`strip.ts`), upstream sync (`sync-upstream.ts`)
- `mtalk/` — `upstream-skips.txt` and `HUMAN-DECISIONS.md`
- `apps/server/src/velo/` — mTalk-only server features (e.g. Fleet FTS5 index in separate `fleet-index.sqlite`, never adding migrations to `statev2.sqlite`)
- `packages/contracts/src/velo/` — mTalk-only RPC, MCP, and HTTP contracts
- `packages/client-runtime/src/velo/` — Shared client RPC atoms (Web, Desktop, Mobile)
- `apps/web/src/velo/` & `apps/mobile/src/velo/` — Client UI surfaces
