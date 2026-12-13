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
DESKTOP_VISIBLE=1
STAGE_DIR=""
OLD_APP=""
GUI_PID=""
mtalk_log() {
  printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"
}
mtalk_gui_pid() {
  lsappinfo info -only pid -app "$1" 2>/dev/null | sed -n 's/.*pid[[:space:]]*=[[:space:]]*\([0-9][0-9]*\).*/\1/p' | head -n 1
}
mtalk_refresh_ls() {
  if command -v lsregister >/dev/null 2>&1; then
    lsregister -f "$1" >/dev/null 2>&1 || true
  elif [ -x /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister ]; then
    /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$1" >/dev/null 2>&1 || true
  fi
}
mtalk_reopen() {
  old_pid="${1:-}"
  if [ "$DESKTOP_VISIBLE" -eq 0 ]; then
    mtalk_log "==> Launching mTalk (desktop session not visible; skipping pid check)..."
    env -u ELECTRON_RUN_AS_NODE open "$APP_PATH"
    return $?
  fi
  attempt=1
  while [ "$attempt" -le 4 ]; do
    if [ "$attempt" -eq 4 ]; then
      mtalk_log "==> Launching mTalk (attempt $attempt/4 with open -n)..."
      env -u ELECTRON_RUN_AS_NODE open -n "$APP_PATH" || true
    else
      mtalk_log "==> Launching mTalk (attempt $attempt/4)..."
      env -u ELECTRON_RUN_AS_NODE open "$APP_PATH" || true
    fi
    j=0
    new_pid=""
    while [ "$j" -lt 20 ]; do
      new_pid="$(mtalk_gui_pid com.markwai.mtalk)"
      if [ -n "$new_pid" ] && [ "$new_pid" != 0 ] && [ "$new_pid" != "$old_pid" ] && kill -0 "$new_pid" 2>/dev/null; then
        mtalk_log "==> mTalk relaunched (pid $new_pid)."
        return 0
      fi
      sleep 0.25
      j=$((j + 1))
    done
    mtalk_log "==> mTalk did not register a new pid after attempt $attempt (lsappinfo pid=${new_pid:-none})."
    attempt=$((attempt + 1))
  done
  return 1
}
mtalk_swap_cleanup() {
  result=$?
  trap - EXIT INT TERM HUP
  rollback_failed=0
  if [ -n "$OLD_APP" ] && [ ! -e "$APP_PATH" ] && [ -d "$OLD_APP" ]; then
    if ! mv "$OLD_APP" "$APP_PATH"; then
      rollback_failed=1
      result=1
      mtalk_log "Couldn't restore $APP_PATH; previous app kept at $OLD_APP." >&2
    fi
  fi
  if [ "$rollback_failed" -eq 0 ] && [ -n "$STAGE_DIR" ]; then rm -rf "$STAGE_DIR" || true; fi
  if [ -n "$UPDATE_TMP_DIR" ]; then rm -rf "$UPDATE_TMP_DIR" || true; fi
  if [ "$result" -ne 0 ] && [ "$INSTALLED" -eq 1 ]; then
    mtalk_log "The new mTalk is installed, but a step after that failed (exit $result)." >&2
  elif [ "$rollback_failed" -ne 0 ]; then
    mtalk_log "mTalk update failed (exit $result); previous app could not be restored automatically." >&2
  elif [ "$result" -ne 0 ]; then
    mtalk_log "mTalk update failed (exit $result); the installed app is unchanged." >&2
    # Reopen only what this script quit; a refusal before that leaves things as they were.
    if [ -d "$APP_PATH" ] && [ "$WAS_RUNNING" -eq 1 ]; then
      mtalk_refresh_ls "$APP_PATH"
      mtalk_reopen "$GUI_PID" || true
    fi
  fi
  exit "$result"
}
trap mtalk_swap_cleanup EXIT
trap 'exit 1' INT TERM HUP
# Outside the desktop session (such as over SSH) the running app is invisible, so it can't be quit.
if [ -z "$(mtalk_gui_pid com.apple.dock)" ]; then
  if [ "${MTALK_ALLOW_NO_DESKTOP_SESSION:-0}" != 1 ]; then
    mtalk_log "This shell can't see the Mac's desktop session (for example over SSH), so it can't tell whether mTalk is open. Run it on the Mac itself, or quit mTalk there and rerun with MTALK_ALLOW_NO_DESKTOP_SESSION=1." >&2
    exit 1
  fi
  DESKTOP_VISIBLE=0
fi
STAGE_DIR="$(mktemp -d "$(dirname "$APP_PATH")/.mtalk-update.XXXXXX")"
# Avoid .app names inside /Applications so LaunchServices never registers transient copies.
STAGED_APP="$STAGE_DIR/staged"
OLD_APP="$STAGE_DIR/previous"
# Copy and clear quarantine before interrupting the running app.
ditto "$SOURCE_APP" "$STAGED_APP"
xattr -cr "$STAGED_APP"
GUI_PID="$(mtalk_gui_pid com.markwai.mtalk)"
if [ -n "$GUI_PID" ] && [ "$GUI_PID" != 0 ]; then
  WAS_RUNNING=1
  mtalk_log "==> Quitting mTalk (pid $GUI_PID)..."
  osascript -e 'ignoring application responses' -e 'tell application id "com.markwai.mtalk" to quit' -e 'end ignoring' >/dev/null 2>&1 || true
  i=0
  while kill -0 "$GUI_PID" 2>/dev/null && [ "$i" -lt 80 ]; do
    sleep 0.25
    i=$((i + 1))
  done
  if kill -0 "$GUI_PID" 2>/dev/null; then
    mtalk_log "==> mTalk (pid $GUI_PID) still running after 20s; sending SIGKILL..."
    kill -KILL "$GUI_PID" 2>/dev/null || true
    k=0
    while kill -0 "$GUI_PID" 2>/dev/null && [ "$k" -lt 12 ]; do
      sleep 0.25
      k=$((k + 1))
    done
  fi
  ls_i=0
  while [ "$(mtalk_gui_pid com.markwai.mtalk)" = "$GUI_PID" ] && [ "$ls_i" -lt 40 ]; do
    sleep 0.25
    ls_i=$((ls_i + 1))
  done
  if [ "$(mtalk_gui_pid com.markwai.mtalk)" = "$GUI_PID" ]; then
    mtalk_log "==> LaunchServices still listed pid $GUI_PID after 10s; continuing."
  fi
fi
mtalk_log "==> Installing $APP_PATH..."
if [ -e "$APP_PATH" ]; then mv "$APP_PATH" "$OLD_APP"; fi
mv "$STAGED_APP" "$APP_PATH"
INSTALLED=1
rm -rf "$OLD_APP" || true
rm -rf "$STAGE_DIR" || true
STAGE_DIR=""
if [ -n "$UPDATE_TMP_DIR" ]; then
  rm -rf "$UPDATE_TMP_DIR" || true
  UPDATE_TMP_DIR=""
fi
# Refresh LaunchServices synchronously so open launches the new bundle inode rather than a stale deleted one.
mtalk_refresh_ls "$APP_PATH"
SERVICE_RESTART_FAILED=0
SERVICE="gui/$(id -u)/com.markwai.mtalk.service"
if launchctl print "$SERVICE" >/dev/null 2>&1; then
  mtalk_log "==> Restarting the background service..."
  launchctl kickstart -k "$SERVICE" || SERVICE_RESTART_FAILED=1
fi
REOPEN_FAILED=0
if [ "$REOPEN" = always ] || { [ "$REOPEN" = if-running ] && [ "$WAS_RUNNING" -eq 1 ]; }; then
  if ! mtalk_reopen "$GUI_PID"; then
    mtalk_log "Couldn't reopen mTalk; open it from Applications." >&2
    REOPEN_FAILED=1
  fi
fi
if [ "$SERVICE_RESTART_FAILED" -ne 0 ]; then
  mtalk_log "mTalk updated, but the background service could not restart." >&2
  exit 1
fi
if [ "$REOPEN_FAILED" -ne 0 ]; then
  exit 1
fi
mtalk_log "==> Updated $APP_PATH."
# --- end mTalk app swap ---
