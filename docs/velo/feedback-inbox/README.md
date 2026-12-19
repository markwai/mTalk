# Feedback inbox on Workers

## Problem and goal

The beta feedback inbox must accept the existing Velo report contract and file scrubbed reports in
`markwai/velo-feedback`. It needs to run on the Cloudflare Workers free plan without weakening
authentication, validation, rate limiting, timeout, fencing, or deduplication behavior.

## Upstream prior art

The upstream repository has no feedback-inbox service or Cloudflare Worker implementation. The
feedback delivery history in the fork is based on the upstream feedback work, including the private
inbox delivery commit and the later GitHub marker and timeout hardening. The upstream issue and pull
request searches for `feedback inbox`, `cloudflare worker`, and `durable object` had no related
implementation to adopt.

- [Upstream repository search](https://github.com/pingdotgg/t3code/search?q=feedback+inbox&type=code)
- [Upstream issue search](https://github.com/pingdotgg/t3code/issues?q=feedback+inbox)
- [Upstream pull request search](https://github.com/pingdotgg/t3code/pulls?q=feedback+inbox)

## Options considered

- Keeping the Node HTTP service on Fly would retain isolate-local limits and dedupe state and would
  require a paid deployment path.
- Cloudflare Rate Limiting bindings cannot implement the old strict one-hour, account-wide quota.
  Their short per-location windows would allow substantially more reports.
- Two SQLite-backed Durable Objects preserve the old quota semantics and give each report its own
  serialized dedupe record on the free plan.

## Decision

Use one Request-to-Response Worker core. `RATE_LIMIT.idFromName("quota")` stores timestamp rows
for the global and per-IP counters, prunes entries outside the configured window, and checks both
limits in one SQLite transaction before the body is read or dedupe starts. A covering index on
`(scope, quota_key, occurred_at)` keeps both count queries indexed. The `INBOX_IP_LIMIT`,
`INBOX_GLOBAL_LIMIT`, and `INBOX_RATE_WINDOW_MS` overrides remain supported.

`REPORT_DEDUPE.idFromName(reportId)` stores the created issue URL in SQLite. It checks that row
synchronously, coalesces concurrent filing attempts with an in-flight promise, and returns the same
502 to waiters when the first attempt fails. If GitHub has accepted or found the issue but the
Durable Object write fails, the successful filing result is still returned. GitHub search remains
the recovery path when an issue was created before the Durable Object stored its result.

Cloudflare documents SQLite-backed Durable Objects on the free plan at
<https://developers.cloudflare.com/durable-objects/platform/limits/>.

## Implementation

- `services/feedback-inbox/server.mjs` is the Worker handler, quota object, dedupe object,
  validation, and GitHub sink.
- `services/feedback-inbox/wrangler.jsonc` declares both SQLite Durable Object classes and disables
  Wrangler metrics.
- `services/feedback-inbox/server.test.mjs` runs with Node's test runner, uses `node:sqlite` for
  in-memory Durable Object state, and drives the default Worker export.
- `services/feedback-inbox/README.md` documents deployment, token rotation, quota semantics, and
  retry behavior.
