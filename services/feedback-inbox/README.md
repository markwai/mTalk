# Velo feedback inbox

This small HTTPS service accepts scrubbed Velo beta feedback and files it in a private GitHub repository. It never logs request bodies. The GitHub credential stays in Fly secrets. The inbox token is a revocable write-only capability shipped in a Velo build.

## Deploy on Fly.io

Create a fine-grained GitHub token scoped only to the private feedback repository, with Issues
read/write and Metadata read permissions. Set an expiry and calendar a renewal reminder. An
expired token makes every report fail. Generate a separate random inbox token with a password
manager and save it for the Velo build.

From this directory, run the following in Bash. Paste each token at its hidden prompt and
press Enter. The subshell passes the secrets to Fly on standard input and discards the variables
when it exits. Change the repository name if needed.

```sh
fly auth login
fly apps create velo-feedback-inbox
(
  set +x
  printf 'GitHub token: '; stty -echo; IFS= read -r github_token; stty echo; printf '\n'
  printf 'Inbox token: '; stty -echo; IFS= read -r inbox_token; stty echo; printf '\n'
  [ -n "$github_token" ] && [ -n "$inbox_token" ] || exit 1
  printf 'GITHUB_TOKEN=%s\nGITHUB_REPO=markwai/velo-feedback\nINBOX_TOKENS=%s\n' \
    "$github_token" "$inbox_token" | fly secrets import --stage
) && fly deploy --ha=false
```

Keep this service on one machine because rate limits and deduplication are in memory
(`fly deploy --ha=false`, or `fly scale count 1`).

Before building Velo, set `VELO_FEEDBACK_INBOX_URL=https://velo-feedback-inbox.fly.dev`
and `VELO_FEEDBACK_INBOX_TOKEN` to the inbox token in `.env.velo.local`. Keep the GitHub
token out of that file and never commit it.

## Delivery and retries

Velo waits 15 seconds for the inbox. GitHub search and issue creation share one 8-second deadline.
A timeout leaves delivery unconfirmed. GitHub may have created the issue even if its response was lost.
Retrying from the card sends the original report with the same ID.

The inbox coalesces concurrent requests and remembers the last 1,000 accepted IDs in memory.
After a restart or cache eviction, deduplication is best effort. The inbox searches for the ID
and checks the exact first line of each issue. A retry before GitHub indexes the issue can create
a duplicate.

For local tests set `GITHUB_API_URL` to a fake GitHub endpoint and use a dummy token. The default is
`https://api.github.com`. The endpoint receives the GitHub token.

## Rotate a token

These snippets work in zsh, bash and sh. Keep the old token while old builds are in use, then set a comma-separated replacement set and deploy:

```sh
(
  set +x
  printf 'Old inbox token: '; stty -echo; IFS= read -r old_token; stty echo; printf '\n'
  printf 'New inbox token: '; stty -echo; IFS= read -r new_token; stty echo; printf '\n'
  [ -n "$old_token" ] && [ -n "$new_token" ] || exit 1
  printf 'INBOX_TOKENS=%s,%s\n' "$old_token" "$new_token" | fly secrets import --stage
) && fly deploy --ha=false
```

After all old builds are retired, remove the old value and deploy again.

```sh
(
  set +x
  printf 'Inbox token: '; stty -echo; IFS= read -r inbox_token; stty echo; printf '\n'
  [ -n "$inbox_token" ] || exit 1
  printf 'INBOX_TOKENS=%s\n' "$inbox_token" | fly secrets import --stage
) && fly deploy --ha=false
```

## Kill switch

Disable delivery without rebuilding Velo:

```sh
fly secrets set INBOX_DISABLED=1
```

Restore it with `fly secrets unset INBOX_DISABLED`. The app keeps failed reports local and leaves approved cards pending while the inbox is unavailable.

The default limits are 30 requests per IP and 200 requests globally per hour. They can be changed with `INBOX_IP_LIMIT`, `INBOX_GLOBAL_LIMIT`, and `INBOX_RATE_WINDOW_MS`.

Triage issues and delete the report after about 30 days.
