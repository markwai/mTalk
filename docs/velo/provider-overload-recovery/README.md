# Provider overload recovery

## Problem & goal

Short provider capacity failures should recover without making Mark resend a prompt. Codex
already retries `serverOverloaded` in-turn for short failures. CLIProxyAPI's Claude
`auth_unavailable` path already uses usage-limit recovery. The remaining gap is an exhausted
overload failure that ends a run and leaves the thread idle, especially across a mTalk rebuild or
server restart.

The goal is a per-machine mTalk app setting that lets a user opt into durable retries during a
local-time window, intended for overnight recovery. A thread can recover after the app is closed,
while the user retains clear controls to retry now or cancel.

Out of scope for this workstream are changing CLIProxyAPI cooldown policy, automatic model
failover, and adding every provider's overload taxonomy in the first pass.

## Upstream prior art

- [pingdotgg/t3code#23399](https://github.com/pingdotgg/t3code/issues/23399) asks for durable
  continuation after rate-limit and provider 5xx failures.
- [pingdotgg/t3code#25611](https://github.com/pingdotgg/t3code/pull/25611) merged bounded in-turn
  recovery for Codex `serverOverloaded`. mTalk keeps that first tier.
- mTalk's [usage-limit-recovery](../usage-limit-recovery/README.md) workstream already provides
  hub cooldown lookup, backoff, persisted recovery identity, cancellation, and restart recovery.

## Decision

Use a durable provider-recovery path beside usage-limit recovery. Keep overloads classified as
`provider_error` and attach an explicit overload recovery kind, so quota wording and usage-limit
snooze behavior do not appear for capacity failures.

The mTalk UI owns the preference, while the effective policy is persisted on each server. This
lets the server continue after the app closes, keeps machines independent, and avoids making one
Mac's overnight hours control another. The policy is off by default and has a local-time start and
end, defaulting to 22:00–07:00. A failure arms immediately, then dispatches only inside the next
allowed window. Manual Retry now bypasses the window for that thread.

Durable retries use a capped five-attempt ladder with deterministic jitter to avoid a retry herd.
User messages, Stop, archive, settlement, and pending approvals cancel the automatic continuation.
Exhaustion leaves a manual Retry action.

The first provider scope is Codex overload exhaustion and direct Claude 529 exhaustion. Claude
CLIProxyAPI `503 auth_unavailable` remains on the existing usage-limit path. Other providers need
separate evidence and are later work.

## What users will hit

| Action / case                           | What happens                                                  | When       | Who chose       | Type        | Why                                                         |
| --------------------------------------- | ------------------------------------------------------------- | ---------- | --------------- | ----------- | ----------------------------------------------------------- |
| Enable overload recovery                | mTalk shows an overload recovery setting with start/end times | this build | user asked      | decision 1  | This is an app preference, rather than a CLIProxyAPI switch |
| Leave it disabled                       | No durable overload retry is armed                            | this build | agent chose     | consequence | The feature is opt-in                                       |
| Overload during the window              | Retry is scheduled with a capped backoff and jitter           | this build | user asked      | consequence | Overnight recovery is the intended use                      |
| Overload outside the window             | Failure is retained and waits for the next window             | this build | user asked      | consequence | Daytime work should not restart unattended                  |
| Manual Retry now                        | The selected thread retries immediately                       | this build | agent chose     | decision 2  | Users need an escape hatch outside the window               |
| App is closed or rebuilt                | The server continues an armed retry                           | this build | agent chose     | consequence | Recovery is server-owned and durable                        |
| User sends, stops, archives, or settles | Automatic retry is cancelled                                  | this build | agent chose     | consequence | New intent wins over stale recovery                         |
| Pending approval exists                 | Automatic retry waits and does not bypass approval            | this build | agent chose     | consequence | Recovery must not weaken permissions                        |
| Multiple threads fail together          | Jitter spaces retries                                         | this build | agent chose     | decision 3  | Avoid re-triggering the same provider cooldown              |
| Five attempts fail                      | Automatic recovery stops and exposes Retry                    | this build | agent chose     | decision 4  | Avoid an unattended loop                                    |
| Codex short capacity failure            | Existing in-turn retry remains                                | no change  | already existed | consequence | It is faster and keeps one run alive                        |
| Claude CLIProxyAPI auth pool cooldown   | Existing usage-limit recovery remains                         | no change  | already existed | consequence | It already has hub-specific reset handling                  |
| Other providers                         | No durable overload recovery                                  | later      | agent chose     | decision 5  | Provider error evidence and semantics vary                  |

## Implementation

One reviewable change across contracts, server settings and recovery, web, mobile, and replay
tests. The server-side policy is persisted through the existing settings service. Recovery state is
keyed to a failed run and uses repeat-safe command IDs. The UI renders a distinct overload card so
it does not link to usage limits or use quota language.

## Proof and staging

Local replay tests will prove arming, window boundaries, jittered capped retries, cancellation,
restart recovery, queued-message precedence, delegated-child completion, and catalog omission.
Real upstream 503/529 behavior remains a staging-only check because a local harness cannot safely
produce an OpenAI overload storm.
