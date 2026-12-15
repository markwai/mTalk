# Workstream routing

Checks the shipped routing prompt against a fictionalized 2026-12-08 idle/reviewers misroute and continuation, status, new-task, PR-number and short-follow-up controls. Imports both instructions and prompt construction from the server source. Routing requires the expected target and a nonempty explanation. Additional cases in `organizer.ts` exercise the production placement, suggestion and Build instructions against fictional password-reset work. They check that clear matches reuse the right group, ambiguous matches stay out, dismissed sets stay apart, and only a requested gap creates a new task. A brief case checks that pending CI alone never prompts the owner to chase reviewers.

| Default model | Access                                      | Cost                                               |
| ------------- | ------------------------------------------- | -------------------------------------------------- |
| `gpt-6-luna`  | Local CLIProxyAPI through `shared/proxy.ts` | Subscription; the proxy reports tokens, not prices |

Run from `evals`: `pnpm workstream-routing --out runs/first --samples 2`. Options: `--model`, `--case` (repeatable), `--samples`, `--baseline <earlier directory>`. Results and summary are JSON. A case fails when at least half of its samples fail.

Add fictional cases to `cases.ts`, cite the originating behavior, and specify the expected key, `new`, or `answer`. Never add user data.
