# Fleet Settings Sync (Phase 1: Server Settings)

## Problem & Goal

mTalk inherited four overlapping settings storage tiers (`mtalk-config` fleet JSON files, connected-Mac online fan-out for 9 `SHARED_SERVER_SETTING_KEYS`, per-Mac `settings.json`, and per-device `ClientSettings` / iOS `mobile-preferences`). Changing a preference on one Mac either required repeating it on every other Mac or silently missed asleep/offline Macs.

**Goal:** Collapse mTalk's server-settings tiers into **2 clear tiers**:

1. **Fleet-synced (default)** — synced across every Mac in the fleet via `fleet-settings.json` in `<user>/mtalk-config` plus immediate online poke-and-pull, with an explicit per-Mac **`Local only ×`** override toggle.
2. **Local only** — secrets, filesystem paths, hardware/power/device settings, privileged access/execution controls, per-Mac identity, and `ProjectId`-keyed overrides.

**Phased rollout:**

- **Phase 1 (this build):** 48 safe `ServerSettings` keys (46 logical entries). `fleet-settings.json` preserves unknown top-level namespaces (`keybindings`, `client`, future fields) verbatim so later phases plug in without migrations.
- **Phase 1b (follow-up):** Custom Keybindings (deferred due to 3-state unassigned/`when: "false"` vs. startup default backfill and ordering semantics).
- **Phase 2 (follow-up):** `ClientSettings` / iOS `mobile-preferences` under the `client` namespace.

## Upstream Prior Art

Checked `pingdotgg/t3code` on 2026-12-11:

- Merged commits `5a9b56291f`, `f7a23f0789`, `cfddb4201d`, `4d16e6bc6f`: client-side online-only fan-out for 9 `SHARED_SERVER_SETTING_KEYS`.
- Open PRs `#41091` (agent settings editing) and `#51106` (project actions sync).
- No upstream durable fleet settings store or per-Mac local-override layer. We build this in `mtalk/` namespaces with minimal upstream registration hooks.

## Locked Decisions (D1–D5)

1. **D1 — Explicit server-enforced overrides:** A per-row **Override on this Mac** / **`Local only ×`** control toggles override state stored in `~/.mtalk/userdata/mtalk-fleet-settings.json`. Editing a non-overridden synced key updates Fleet; editing an overridden key stays local on that Mac. Incoming pulls/pokes and connected-Mac fan-out skip overridden keys.
2. **D2 — Poke-and-pull via `mtalk-config`:** The editing Mac debounces and writes `fleet-settings.json` (single source of truth; single immutable `{ value, updatedAt, by }` revision per logical entry) and sends a lightweight `sha` poke over `FleetFeedHttp` to online peer Macs so they pull immediately. Offline/asleep Macs catch up on startup, Desktop wake (`HostPowerMonitor`), and the 5-minute `FleetProfileService` sync loop.
3. **D3 — One-time join conflict choice:** When a Mac joins an existing `fleet-settings.json` and has local non-default keys that differ from Fleet, surface a compact banner: _"N settings differ from your fleet — Use fleet / Keep this Mac's as overrides"_ (and never silently auto-adopt destructive `cleanup` rules). Keys still at default adopt Fleet automatically; local customizations absent from Fleet seed into Fleet. First Mac with no `fleet-settings.json` seeds only its non-default keys (re-running join rules on 409/422 race).
4. **D4 — Keybindings deferred to Phase 1b.**
5. **D5 — Agent edits stay Tier 1:** Agent edits to Fleet-synced keys remain Tier 1 auto-apply with explicit _"applied across fleet"_ wording and fleet-aware undo.

## Key Invariants

- **Strict allow-list & zero secrets:** 48 raw `ServerSettings` keys (46 logical entries; coupled groups `cleanup` = `worktreeCleanup` + `storageCleanup` and `idleCompaction` = `compactIdleThreads` + `idleCompaction`). Permanent contract test verifies every allow-listed key requires strictly `[settings:write]` and rejects any `containsSecretReference` payload on both push and receive.
- **Single immutable revision:** `updatedAt` is stamped once at the local write boundary (`max(now, lastSeen + 1ms)`, writer-clamped against future clock skew, never re-stamped on 409/422 retry; deterministic tie-break by `by: string`). Resets write explicit default values (never delete the key). Map-valued keys (`usagePriceOverrides`, `usageModelAliases`) diff current vs. incoming and emit `null` deletions on apply.
- **Safe raw disk reading:** Never diff `subscribeChanges` (which emits effective settings, decrypted secrets, and managed policy). Capture writes at the `ServerSettings` mutation boundary (with explicit `fromFleet` guard) and read raw persisted disk JSON without managed-policy overlay for join/reconcile, pausing sync if `settings.json` is unreadable/corrupt.
- **Partial decode & provider-scoped (`F*`) compatibility:** Decode each entry independently; apply the 6 provider-scoped model selections only when the target Mac has that `instanceId` enabled in `providerInstances` or `textGenerators` with a compatible driver.
- **Lifecycle & dev isolation:** Durable pending queue in `mtalk-fleet-settings.json`, repo-keyed cache (`fullName`), clean handling of `removedFromFleet`, `rejoinFleet`, repo switch, and sign-out, plus strict `isDevIsolatedServer` gating (`MTALK_FLEET_SETTINGS_ALLOW_DEV=1` opt-in for tests).

## Implementation

- **Contracts & Shared:** `packages/contracts/src/mtalk/fleetSettings.ts`, `packages/shared/src/mtalk/fleetSettings.ts`, `packages/client-runtime/src/mtalk/fleetSettings/` (live `mtalkFleetSettingsSnapshot` streamed on `ServerConfig`)
- **Server:** `apps/server/src/mtalk/fleetSettings/fleetSettingsFile.ts`, `apps/server/src/mtalk/fleetSettings/FleetSettingsService.ts`, plus poke route in `apps/server/src/mtalk/fleet/FleetFeedHttp.ts` and sync/wake hooks in `apps/server/src/mtalk/remote/FleetProfileService.ts` and `apps/server/src/server.ts`
- **Web & Mobile:** `apps/web/src/mtalk/settings/FleetSettingOverridePill.tsx`, `apps/web/src/mtalk/settings/FleetSettingsBanner.tsx`, `apps/mobile/src/mtalk/settings/FleetSettingBadge.tsx`, `apps/mobile/src/mtalk/settings/MobileFleetSettingsBanner.tsx`
