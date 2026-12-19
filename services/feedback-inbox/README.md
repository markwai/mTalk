# Velo feedback inbox

This small HTTPS service accepts scrubbed Velo beta feedback and files it in a private GitHub repository. It never logs request bodies. The GitHub credential stays in Fly secrets. The inbox token is a revocable write-only capability shipped in a Velo build.

## Deploy on Fly.io

Run these commands from this directory after logging in to Fly:

```sh
fly auth login
fly apps create velo-feedback-inbox
fly secrets set GITHUB_TOKEN=... GITHUB_REPO=markwai/velo-feedback INBOX_TOKENS=replace-with-a-random-token
fly deploy --ha=false
```

Use a fine-grained GitHub token scoped only to the private feedback repository, with Issues
read/write and Metadata read permissions. Set an expiry and calendar a renewal reminder. An
expired token makes every report fail. Keep this service on one machine because rate limits and
deduplication are in memory (`fly deploy --ha=false`, or `fly scale count 1`). `fly secrets set`
already redeploys the app.

Set `VELO_FEEDBACK_INBOX_URL=https://velo-feedback-inbox.fly.dev` and `VELO_FEEDBACK_INBOX_TOKEN=replace-with-a-random-token` in `.env.velo.local` before building Velo. Do not commit that file.

## Rotate a token

Keep the old token while old builds are in use, then set a comma-separated replacement set and deploy:

```sh
fly secrets set INBOX_TOKENS=old-token,new-token
```

After all old builds are retired, remove the old value and deploy again.

## Kill switch

Disable delivery without rebuilding Velo:

```sh
fly secrets set INBOX_DISABLED=1
```

Restore it with `fly secrets unset INBOX_DISABLED`. The app keeps failed reports local and leaves approved cards pending while the inbox is unavailable.

The default limits are 30 requests per IP and 200 requests globally per hour. They can be changed with `INBOX_IP_LIMIT`, `INBOX_GLOBAL_LIMIT`, and `INBOX_RATE_WINDOW_MS`.

Triage issues and delete the report after about 30 days.
