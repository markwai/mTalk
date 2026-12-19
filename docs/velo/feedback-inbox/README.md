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
- A Worker with in-memory Maps would lose coalescing and accepted IDs when requests move between
  isolates.
- A Worker Rate Limiting binding plus a SQLite-backed Durable Object supplies distributed rate
  limiting and per-report serialization on the free plan.

## Decision

Use one Request-to-Response Worker core. Cloudflare Rate Limiting bindings provide the per-IP and
global limits. A Durable Object selected with `idFromName(reportId)` runs the GitHub search/create
operation and stores the created issue URL in SQLite. The GitHub search remains the recovery path
when an issue was created before the Worker could persist its result.

Cloudflare documents Rate Limiting bindings at
<https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/> and SQLite-backed
Durable Objects on the free plan at
<https://developers.cloudflare.com/durable-objects/platform/limits/>.

## Implementation

- `services/feedback-inbox/server.mjs` is the Worker handler, validation and GitHub sink.
- `services/feedback-inbox/wrangler.jsonc` declares the Worker, rate limit bindings, and SQLite
  Durable Object.
- `services/feedback-inbox/server.test.mjs` runs with Node's test runner and fakes both bindings.
- `services/feedback-inbox/README.md` documents deployment, token rotation, and retry behavior.
