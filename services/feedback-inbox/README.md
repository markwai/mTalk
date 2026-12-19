# Velo feedback inbox

This small HTTPS service accepts scrubbed Velo beta feedback and files it in a private GitHub repository. It never logs request bodies. The GitHub credential stays in Cloudflare Worker secrets. The inbox token is a revocable write-only capability shipped in a Velo build.

## Deploy on Cloudflare Workers

Create a fine-grained GitHub token scoped only to the private feedback repository, with Issues
read/write and Metadata read permissions. Set an expiry and calendar a renewal reminder. An
expired token makes every report fail. Generate a separate random inbox token with a password
manager and save it for the Velo build.

Wrangler is pinned to the version used by this service. Mark runs `wrangler login` himself so the
credentials stay in his Cloudflare account. If the account has more than one Cloudflare account, set
`CLOUDFLARE_ACCOUNT_ID` to the intended account ID before login and deploy. From this directory, run
the following in zsh, bash or sh. Paste each token at its hidden prompt and press Enter. The secret values are piped to Wrangler's
stdin and never appear in command arguments or shell history.

```sh
npx wrangler@4.176.0 login
(
  set -e
  set +x
  trap 'stty echo' EXIT
  trap 'exit 130' INT TERM
  stty -echo
  printf 'GitHub token: '
  IFS= read -r github_token
  stty echo
  printf '\n'
  stty -echo
  printf 'Inbox token: '
  IFS= read -r inbox_token
  stty echo
  printf '\n'
  [ -n "$github_token" ] && [ -n "$inbox_token" ] || exit 1
  printf '%s\n' "$github_token" | npx wrangler@4.176.0 secret put GITHUB_TOKEN &&
    printf '%s\n' "$inbox_token" | npx wrangler@4.176.0 secret put INBOX_TOKENS &&
    npx wrangler@4.176.0 deploy
)
```

Wrangler prints the Worker URL after deployment. It has this shape, with your account's Workers
subdomain:

```text
https://velo-feedback-inbox.<subdomain>.workers.dev
```

Before building Velo, put that URL in the gitignored `.env.velo.local` as
`VELO_FEEDBACK_INBOX_URL` and put the inbox token there as `VELO_FEEDBACK_INBOX_TOKEN`. Keep the
GitHub token out of that file and never commit it.

## Delivery and retries

Velo waits 15 seconds for the inbox. GitHub search and issue creation share one 8-second deadline.
A timeout leaves delivery unconfirmed. GitHub may have created the issue even if its response was
lost. Retrying from the card sends the original report with the same ID.

A SQLite-backed Durable Object is keyed by report ID. It checks the stored issue URL, coalesces
concurrent attempts with an in-flight promise, and stores the issue URL after a successful filing.
If GitHub has created or found the issue but the Durable Object write fails, the filing still counts
as delivered and its result is shared with waiters. A failed GitHub attempt returns the same
unavailable result to its waiters, and a later retry can try again. The inbox still searches GitHub
and checks the exact first line because a Worker could lose the response after GitHub created an
issue but before the Durable Object stored the result. GitHub search indexing is eventually
consistent, so a retry during that short gap can still create a duplicate.

A SQLite-backed quota Durable Object keeps a one-hour sliding window across Worker isolates. The
default limits are 30 requests per IP and 200 requests overall per hour. Set `INBOX_IP_LIMIT`,
`INBOX_GLOBAL_LIMIT`, or `INBOX_RATE_WINDOW_MS` to override them.

For local tests set `GITHUB_API_URL` to a fake GitHub endpoint and use a dummy token. The default is
`https://api.github.com`. The endpoint receives the GitHub token.

## Rotate a token

Keep the old token while old builds are in use, then replace the comma-separated secret and deploy.
These snippets work in zsh, bash and sh. The token values are read through hidden prompts and piped
to Wrangler's stdin.

```sh
(
  set -e
  set +x
  trap 'stty echo' EXIT
  trap 'exit 130' INT TERM
  stty -echo
  printf 'Old inbox token: '
  IFS= read -r old_token
  stty echo
  printf '\n'
  stty -echo
  printf 'New inbox token: '
  IFS= read -r new_token
  stty echo
  printf '\n'
  [ -n "$old_token" ] && [ -n "$new_token" ] || exit 1
  printf '%s,%s\n' "$old_token" "$new_token" | npx wrangler@4.176.0 secret put INBOX_TOKENS &&
    npx wrangler@4.176.0 deploy
)
```

After all old builds are retired, replace the value with only the new token and deploy again.

```sh
(
  set -e
  set +x
  trap 'stty echo' EXIT
  trap 'exit 130' INT TERM
  stty -echo
  printf 'Inbox token: '
  IFS= read -r inbox_token
  stty echo
  printf '\n'
  [ -n "$inbox_token" ] || exit 1
  printf '%s\n' "$inbox_token" | npx wrangler@4.176.0 secret put INBOX_TOKENS &&
    npx wrangler@4.176.0 deploy
)
```

## Kill switch

Disable delivery without rebuilding Velo:

```sh
printf '1\n' | npx wrangler@4.176.0 secret put INBOX_DISABLED
```

Restore it with `npx wrangler@4.176.0 secret delete INBOX_DISABLED`. The app keeps failed reports
local and leaves approved cards pending while the inbox is unavailable.

Triage issues and delete the report after about 30 days.
