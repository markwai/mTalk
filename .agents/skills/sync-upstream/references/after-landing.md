# Real-client checks after landing

The parent runs these once the approved sync is on `origin/main`. Work from a fresh checkout of
that revision so the checks include concurrent fork changes. Use the `test-t3-app` skill for
authorized web checks and `test-t3-mobile` for native checks. Follow the runtime's browser and
device permissions. List unavailable workflows as untested with the reason. Keep live installs,
services and other Macs untouched.

## Start empty

Plain `vp run dev` can seed existing state and add the checkout as a project. Use an empty ignored
home to cover first run. Pass flags to the runner directly. Use the same home and pinned Node in
each shell. Pair only the test client and keep credentials out of evidence.

```sh
H="$PWD/.mtalk/first-run"
version=$(node -p 'require("./package.json").engines.node')
fnm exec --using="$version" env T3CODE_DEV_SEED=0 T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD=0 \
  node scripts/dev-runner.ts dev --home-dir "$H"
# If another pairing token is needed
fnm exec --using="$version" node apps/server/src/bin.ts pair --base-dir "$H"
# After adding a project, set project to its ID to start a free Replay turn
fnm exec --using="$version" node apps/server/src/bin.ts thread start --base-dir "$H" --provider devReplay --model showcase "$project" "go"
```

Use Replay (dev). Typing a first message can trigger a paid title request even with Replay.
Start threads through the CLI or `window.t3dev.replay("showcase")` and type follow-ups in them.
The latter uses the open thread's project or the first project from a draft.

## Walk the workflows

- Verify mTalk branding at pairing and first run. Add a small local Git project inside the test
  home. Confirm that `showcase` streams thinking, a plan, tool calls, approval and Markdown.
  Approve, wait for completion and send a follow-up. Open the command palette and every Settings
  section. Check for errors and leftover upstream branding.
- Walk each app-dependent "Still works when" in `mtalk/FORK-CHANGELOG.md`, including machine
  selection, environments, updates and sidebar controls. Use `bench-stream` for the Working
  shelf. A turn awaiting approval belongs under Needs you. Hide the sidebar before comparing
  Comfortable and Wide. No project requires the composer (⌥⌘N) and can cost one title request.
  Only exercise that path if authorized and record the cost.
- Antigravity needs `agy` on PATH. Mobile checks need the device tools and an available device.
  Distinguish missing prerequisites from failures. Remote pairing and sleeping-Mac Fleet search
  need a second machine.
- Check the app-bundle shim and desktop attach before home-owner refusal with
  `bootService.test.ts` and `DesktopHomeOwner.test.ts`. They do not prove a live service install,
  quit during a turn, reconnect, app swap or window reopening. Leave those for an authorized
  live-Mac check.

Record each workflow, client, result and evidence or reason skipped in the report. Summarize
regressions and gaps for Mark. Investigate failures, verify and independently review fixes,
and rerun the workflow. Follow the project's landing rules within the authorized scope.
Stop only your test processes with the harness, close tabs you opened when allowed, and remove
only your temporary checkout once evidence is saved.

Publishing, installing and restarting a service require their own authorization. A requested
`vp run update:mac` quits the app hosting this session and can interrupt work. Run it last,
after core workflows pass, in a process that can survive the session with output saved to a
log. Distinguish starting an update from verifying its relaunch.
