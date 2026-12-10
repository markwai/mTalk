#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ARCH="${MTALK_ARCH:-$(uname -m)}"
case "$ARCH" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|x64) ARCH="x64" ;;
  *) echo "Unsupported macOS arch: $ARCH" >&2; exit 1 ;;
esac

if [ -f "$HOME/.config/vite-plus/env" ]; then
  # shellcheck disable=SC1091
  . "$HOME/.config/vite-plus/env"
fi

if [ -f "$REPO_ROOT/.env.mtalk.local" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$REPO_ROOT/.env.mtalk.local"
  set +a
fi

cd "$REPO_ROOT"

echo "==> Building mTalk.app (macOS $ARCH)..."
node scripts/build-desktop-artifact.ts --platform mac --target dir --arch "$ARCH"

BUILT_APP="$REPO_ROOT/release/mac-${ARCH}/mTalk.app"
if [ ! -d "$BUILT_APP" ]; then
  echo "Expected built app at $BUILT_APP" >&2
  exit 1
fi

SHORT_SHA="$(git rev-parse --short HEAD)"
ORIGIN_URL="$(git remote get-url origin 2>/dev/null || true)"
DEFAULT_REPO="$(printf '%s' "$ORIGIN_URL" | sed -E 's#^https?://github\.com/##; s#^git@github\.com:##; s#\.git$##')"
RELEASE_REPO="${MTALK_RELEASE_REPO:-${DEFAULT_REPO:-markwai/mTalk}}"
BUILD_TAG="${MTALK_BUILD_TAG:-local-${SHORT_SHA}}"

node -e '
  const fs = require("node:fs");
  const info = {
    releaseTag: process.argv[2],
    commit: process.argv[3],
    builtAt: new Date().toISOString(),
    releaseRepo: process.argv[4],
    arch: process.argv[5],
    githubClientId: process.env.MTALK_GITHUB_CLIENT_ID?.trim() || null,
  };
  fs.writeFileSync(process.argv[1], JSON.stringify(info, null, 2) + "\n", "utf8");
' "$BUILT_APP/Contents/Resources/mtalk-build-info.json" "$BUILD_TAG" "$SHORT_SHA" "$RELEASE_REPO" "$ARCH"

bash "$REPO_ROOT/scripts/mtalk/sign-mac-app.sh" "$BUILT_APP"

SOURCE_APP="$BUILT_APP"
APP_PATH=/Applications/mTalk.app
UPDATE_TMP_DIR=""
REOPEN=always
if [ "${MTALK_RELAUNCH:-1}" != "1" ]; then REOPEN=never; fi
# --- mTalk app swap (from MtalkUpdateService.ts APP_SWAP_SCRIPT; keep identical) ---
WAS_RUNNING=0
INSTALLED=0
STAGE_DIR=""
OLD_APP=""
mtalk_gui_pid() {
  lsappinfo info -only pid -app "$1" 2>/dev/null | sed -n 's/.*pid[[:space:]]*=[[:space:]]*\([0-9][0-9]*\).*/\1/p' | head -n 1
}
mtalk_reopen() {
  echo "==> Launching mTalk..."
  env -u ELECTRON_RUN_AS_NODE open -a "$APP_PATH"
}
mtalk_swap_cleanup() {
  result=$?
  trap - EXIT INT TERM HUP
  if [ -n "$OLD_APP" ] && [ ! -e "$APP_PATH" ] && [ -d "$OLD_APP" ]; then
    mv "$OLD_APP" "$APP_PATH" || result=1
  fi
  if [ -n "$STAGE_DIR" ]; then rm -rf "$STAGE_DIR" || true; fi
  if [ -n "$UPDATE_TMP_DIR" ]; then rm -rf "$UPDATE_TMP_DIR" || true; fi
  if [ "$result" -ne 0 ] && [ "$INSTALLED" -eq 1 ]; then
    echo "The new mTalk is installed, but a step after that failed (exit $result)." >&2
  elif [ "$result" -ne 0 ]; then
    echo "mTalk update failed (exit $result); the installed app is unchanged." >&2
    # Reopen only what this script quit; a refusal before that leaves things as they were.
    if [ -d "$APP_PATH" ] && [ "$WAS_RUNNING" -eq 1 ]; then mtalk_reopen || true; fi
  fi
  exit "$result"
}
trap mtalk_swap_cleanup EXIT
trap 'exit 1' INT TERM HUP
# Outside the desktop session (such as over SSH) the running app is invisible, so it can't be quit.
if [ -z "$(mtalk_gui_pid com.apple.dock)" ] && [ "${MTALK_ALLOW_NO_DESKTOP_SESSION:-0}" != 1 ]; then
  echo "This shell can't see the Mac's desktop session (for example over SSH), so it can't tell whether mTalk is open. Run it on the Mac itself, or quit mTalk there and rerun with MTALK_ALLOW_NO_DESKTOP_SESSION=1." >&2
  exit 1
fi
STAGE_DIR="$(mktemp -d "$(dirname "$APP_PATH")/.mtalk-update.XXXXXX")"
STAGED_APP="$STAGE_DIR/mTalk.app"
OLD_APP="$STAGE_DIR/previous.app"
# Copy and clear quarantine before interrupting the running app.
ditto "$SOURCE_APP" "$STAGED_APP"
xattr -cr "$STAGED_APP"
GUI_PID="$(mtalk_gui_pid com.markwai.mtalk)"
if [ -n "$GUI_PID" ] && [ "$GUI_PID" != 0 ]; then
  WAS_RUNNING=1
  echo "==> Quitting mTalk..."
  osascript -e 'tell application id "com.markwai.mtalk" to quit' >/dev/null 2>&1 || true
  i=0
  while kill -0 "$GUI_PID" 2>/dev/null && [ "$i" -lt 32 ]; do
    sleep 0.25
    i=$((i + 1))
  done
  if kill -0 "$GUI_PID" 2>/dev/null; then kill -KILL "$GUI_PID" 2>/dev/null || true; fi
fi
echo "==> Installing $APP_PATH..."
if [ -e "$APP_PATH" ]; then mv "$APP_PATH" "$OLD_APP"; fi
mv "$STAGED_APP" "$APP_PATH"
INSTALLED=1
rm -rf "$OLD_APP" || true
SERVICE_RESTART_FAILED=0
SERVICE="gui/$(id -u)/com.markwai.mtalk.service"
if launchctl print "$SERVICE" >/dev/null 2>&1; then
  echo "==> Restarting the background service..."
  launchctl kickstart -k "$SERVICE" || SERVICE_RESTART_FAILED=1
fi
if [ "$REOPEN" = always ] || { [ "$REOPEN" = if-running ] && [ "$WAS_RUNNING" -eq 1 ]; }; then
  mtalk_reopen || echo "Couldn't reopen mTalk; open it from Applications." >&2
fi
if [ "$SERVICE_RESTART_FAILED" -ne 0 ]; then
  echo "mTalk updated, but the background service could not restart." >&2
  exit 1
fi
echo "==> Updated $APP_PATH."
# --- end mTalk app swap ---
