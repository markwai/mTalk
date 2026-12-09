# Workstream routing

Checks the shipped routing prompt against a fictionalized 2026-12-08 idle/reviewers misroute and continuation, status, new-task, PR-number and short-follow-up controls. Imports both instructions and prompt construction from the server source. The grader accepts only the expected target and a nonempty explanation.

| Default model | Access                                      | Cost                                               |
| ------------- | ------------------------------------------- | -------------------------------------------------- |
| `gpt-6-luna`  | Local CLIProxyAPI through `shared/proxy.ts` | Subscription; the proxy reports tokens, not prices |

Run from `evals`: `pnpm workstream-routing --out runs/first --samples 2`. Options: `--model`, `--case` (repeatable), `--samples`, `--baseline <earlier directory>`. Results and summary are JSON. A case fails when at least half of its samples fail.

Add fictional cases to `cases.ts`, cite the originating behavior, and specify the expected key, `new`, or `answer`. Never add user data.
