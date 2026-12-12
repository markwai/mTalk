# Unified Usage, Accounts & Routing Table

Status: **In review for `main` (Dec 12, 2026).**

## Problem & Goal

**Goal:** Move CLIProxyAPI hub, account, usage, capability, and routing management directly into the top-level **Usage → Limits** screen with a compact sortable table, keep **Settings → Providers** focused on CLI setup/updates/models, support `/regex/` routing patterns alongside globs, and surface per-account features (plan, routed models, speed tiers, and Codex cyber/Daybreak access).

## Upstream Prior Art

Checked `pingdotgg/t3code` PRs, issues, and Discussions on 2026-12-12: no upstream PR builds a unified hub account table, `/regex/` routing, or per-account capability probing. Related items:

- `#11171` (closed), `#45914` (closed): older provider settings / Codex usage experiments.
- `#28842` (open): floating settings panel redesign.
- `#44368` (open): caching CLIProxyAPI routed models between usage polls.
- `#54442` (closed): editing usage providers after creation.

## Signed-off Decisions

| Decision                            | Choice                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where accounts, hubs & routing live | Directly in the top-level **Usage → Limits** screen (compact sortable table + inline **Hubs & routing** panel + **Check features** probe). `Settings → Providers` replaces `UsageProviderSettings` with an **Open Usage** link and moves `Use this Mac's own agy sign-in` into the **Antigravity** provider card.                         |
| Per-account capabilities            | Show existing metadata immediately (`createdAt` for Recently added sort, plan, Fable reserve, routed models, cooldowns) plus an on-demand cached probe (`probeCapabilities`) querying Codex `/backend-api/codex/models` (model entitlements, Fast/Ultrafast tiers, `cyber` / `daybreak` access) and Claude routed models via CLIProxyAPI. |
| Routing tier patterns               | Support both case-insensitive globs (`mark*`, `*@hamming.ai`) and `/regex/` syntax (`/^sumanyu\+[79]/`) with inline validation, preserve `hubAccountStates` across transient hub restarts in `keepLastGoodReadings`, and warm empty caches on `hubRoutingGet`.                                                                            |

## Implementation

- **Contracts & shared:** `packages/contracts/src/mtalk/usage/{contracts,hubAccounts}.ts`, `packages/shared/src/mtalk/hubRouting.ts`, `packages/client-runtime/src/mtalk/usage/{hubRouting,accountTable}.ts`
- **Server:** `apps/server/src/mtalk/usage/hubAccountState.ts`, `apps/server/src/usage/{cliproxyApi,HubAccounts,UsageLimitSources}.ts`
- **Web & Desktop:** `apps/web/src/mtalk/usage/{AccountRows,HubAccounts,HubRouting,UsageHubPanel,DetectedSources,ProviderHubAccounts}.tsx`, `apps/web/src/components/settings/{ProviderSettingsPanel,ProviderInstanceCard}.tsx`
- **Mobile:** `apps/mobile/src/mtalk/usage/{AccountRows,HubAccounts,HubRouting}.tsx`
