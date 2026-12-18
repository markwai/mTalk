#!/usr/bin/env bash
set -euo pipefail

# The app from before it became Velo has another bundle identifier, so macOS treats this build as a
# different app. Swapping it in would strand that install's service and launchers; the one-time
# migration moves them across.
legacy_bundle_installed() {
  [ -d /Applications/mTalk.app ] && return 0
  [ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' /Applications/Velo.app/Contents/Info.plist 2>/dev/null || true)" = com.markwai.mtalk ]
}
if legacy_bundle_installed; then
  echo "This Mac has the app from before it became Velo. Run the one-time migration instead:" >&2
  echo "curl -fsSL https://raw.githubusercontent.com/markwai/mTalk/main/scripts/mtalk/migrate-to-velo.sh | bash" >&2
  exit 1
fi

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ARCH="${VELO_ARCH:-${MTALK_ARCH:-$(uname -m)}}"
case "$ARCH" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|x64) ARCH="x64" ;;
  *) echo "Unsupported macOS arch: $ARCH" >&2; exit 1 ;;
esac

if [ -f "$HOME/.config/vite-plus/env" ]; then
  # shellcheck disable=SC1091
  . "$HOME/.config/vite-plus/env"
fi

# .env.mtalk.local is the name this file had before the rename; it is still read.
for env_file in "$REPO_ROOT/.env.mtalk.local" "$REPO_ROOT/.env.velo.local"; do
  if [ -f "$env_file" ]; then
    set -a
    # shellcheck disable=SC1090
    . "$env_file"
    set +a
  fi
done

cd "$REPO_ROOT"

FORCE_FULL=0
FORCE_RESTART=0
for arg in "$@"; do
  case "$arg" in
    --full) FORCE_FULL=1 ;;
    --force|-f) FORCE_RESTART=1 ;;
  esac
done

SHORT_SHA="$(git rev-parse --short HEAD)"
ORIGIN_URL="$(git remote get-url origin 2>/dev/null || true)"
DEFAULT_REPO="$(printf '%s' "$ORIGIN_URL" | sed -E 's#^https?://github\.com/##; s#^git@github\.com:##; s#\.git$##')"
RELEASE_REPO="${VELO_RELEASE_REPO:-${MTALK_RELEASE_REPO:-${DEFAULT_REPO:-markwai/mTalk}}}"
BUILD_TAG="${VELO_BUILD_TAG:-${MTALK_BUILD_TAG:-local-${SHORT_SHA}}}"
# From productHome.ts POSIX_CONFIGURED_HOME (a test checks); the app swap below uses it too.
velo_physical_path() {
  case "$1" in "~"|"~/"*) set -- "${HOME:-}${1#?}" ;; esac
  if [ -d "$1" ] && (CDPATH= cd "$1" 2>/dev/null && pwd -P); then return 0; fi
  velo_parent=$(CDPATH= cd "$(dirname "$1")" 2>/dev/null && pwd -P) || { printf '%s' "$1"; return 0; }
  printf '%s/%s' "${velo_parent%/}" "$(basename "$1")"
}
# T3CODE_HOME naming ~/.t3, the data folder of upstream T3 Code (a separate install), does not count.
# Without HOME that can't be ruled out, so T3CODE_HOME is ignored then.
velo_configured_home() {
  if [ -n "${VELO_HOME:-}${MTALK_HOME:-}" ]; then printf '%s' "${VELO_HOME:-$MTALK_HOME}"; return 0; fi
  [ -n "${T3CODE_HOME:-}" ] && [ -n "${HOME:-}" ] || return 0
  [ "$(velo_physical_path "$T3CODE_HOME")" = "$(velo_physical_path "${HOME:-}/.t3")" ] || printf '%s' "$T3CODE_HOME"
}
MTALK_HOME_DIR=$(velo_configured_home)
if [ -z "$MTALK_HOME_DIR" ]; then
  # The same rule the app uses: an install from before the rename keeps its data folder.
  MTALK_HOME_DIR="$HOME/.velo"
  if [ -e "$HOME/.mtalk" ] && [ ! -d "$HOME/.velo/userdata" ]; then MTALK_HOME_DIR="$HOME/.mtalk"; fi
fi
INSTALLED_STAMP="/Applications/Velo.app/Contents/Resources/mtalk-build-info.json"
CLI_BIN="$MTALK_HOME_DIR/bin/velo"

SERVICE_PLIST="$HOME/Library/LaunchAgents/com.markwai.velo.service.plist"
LEGACY_SERVICE_PLIST="$HOME/Library/LaunchAgents/com.markwai.mtalk.service.plist"
SERVICE_MANAGED=0
MTALK_HOME_REAL="$(cd "$MTALK_HOME_DIR" 2>/dev/null && pwd -P || printf '%s' "$MTALK_HOME_DIR")"
# A service set up before the rename keeps the former label, and still rules out the overlay.
for service_plist in "$SERVICE_PLIST" "$LEGACY_SERVICE_PLIST"; do
  if [ -f "$service_plist" ] && { grep -Fq "<string>$MTALK_HOME_DIR</string>" "$service_plist" 2>/dev/null || grep -Fq "<string>$MTALK_HOME_REAL</string>" "$service_plist" 2>/dev/null; }; then
    SERVICE_MANAGED=1
  fi
done

if [ "$FORCE_FULL" != "1" ] && [ -f "$INSTALLED_STAMP" ] && [ -x "$CLI_BIN" ] && [ "$SERVICE_MANAGED" != "1" ]; then
  echo "==> Checking shell compatibility for fast app-code overlay..."
  VP_BIN="vp"
  if [ -x "$REPO_ROOT/node_modules/.bin/vp" ]; then
    VP_BIN="$REPO_ROOT/node_modules/.bin/vp"
  fi
  (cd "$REPO_ROOT/apps/desktop" && node scripts/build-preview-annotation-css.mjs >/dev/null && "$VP_BIN" pack >/dev/null)
  COMPAT_MATCH="$(node -e '
    const fs = require("node:fs");
    const installed = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const current = JSON.parse(process.argv[2]);
    const ok = Boolean(
      installed.shellCompatHash &&
      installed.nativeRuntimeHash &&
      installed.shellBuildId &&
      installed.shellCompatHash === current.shellCompatHash &&
      installed.nativeRuntimeHash === current.nativeRuntimeHash
    );
    process.stdout.write(ok ? "1" : "0");
  ' "$INSTALLED_STAMP" "$(node scripts/mtalk/compat-hash.ts print)")"

  if [ "$COMPAT_MATCH" = "1" ]; then
    echo "==> Shell unchanged; building fast app-code overlay (pass --full for full .app rebuild)..."
    OVERLAY_OUT="$(node scripts/mtalk/build-appcode-overlay.ts)"
    APPCODE_BUILD_ID="$(node -e '
      const lines = process.argv[1].split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith("{"));
      const last = lines.at(-1);
      if (!last) throw new Error("build-appcode-overlay.ts produced no JSON output");
      process.stdout.write(JSON.parse(last).appCodeBuildId);
    ' "$OVERLAY_OUT")"
    FORCE_ARGS=()
    if [ "$FORCE_RESTART" = "1" ]; then
      FORCE_ARGS+=(--force)
    fi
    "$CLI_BIN" update \
      --from-dir "$REPO_ROOT/apps/server/dist" \
      --release-tag "$BUILD_TAG" \
      --commit "$SHORT_SHA" \
      --build-id "$APPCODE_BUILD_ID" \
      ${FORCE_ARGS[@]+"${FORCE_ARGS[@]}"}
    exit 0
  fi
  echo "==> Desktop shell or native runtime changed; falling back to full .app build..."
fi

echo "==> Building Velo.app (macOS $ARCH)..."
node scripts/build-desktop-artifact.ts --platform mac --target dir --arch "$ARCH"

BUILT_APP="$REPO_ROOT/release/mac-${ARCH}/Velo.app"
if [ ! -d "$BUILT_APP" ]; then
  echo "Expected built app at $BUILT_APP" >&2
  exit 1
fi

node scripts/mtalk/compat-hash.ts stamp \
  --output "$BUILT_APP/Contents/Resources/mtalk-build-info.json" \
  --tag "$BUILD_TAG" \
  --commit "$SHORT_SHA" \
  --repo "$RELEASE_REPO" \
  --arch "$ARCH" >/dev/null

bash "$REPO_ROOT/scripts/mtalk/sign-mac-app.sh" "$BUILT_APP"

SOURCE_APP="$BUILT_APP"
APP_PATH=/Applications/Velo.app
UPDATE_TMP_DIR=""
REOPEN=always
if [ "${VELO_RELAUNCH:-${MTALK_RELAUNCH:-1}}" != "1" ]; then REOPEN=never; fi
# --- Velo app swap (from MtalkUpdateService.ts APP_SWAP_SCRIPT; keep identical) ---
WAS_RUNNING=0
INSTALLED=0
SWAP_STARTED=0
DESKTOP_VISIBLE=1
STAGE_DIR=""
STAGED_APP=""
OLD_APP=""
GUI_PID=""
LOCK_DIR=""
LOCK_OWNED=0
KEEP_STAGE_DIR=0
STALE_QUIT_FAILED=0
UNVERIFIED_PID_SEEN=0
UNVERIFIED_PIDS=""
STDIO_REDIRECTED=0
EXPECTED_LABEL=""
mtalk_redirect_broken_stdio() {
  [ "$STDIO_REDIRECTED" -eq 0 ] || return 0
  base_dir=$(velo_configured_home)
  if [ -z "$base_dir" ]; then
    # An install from before the rename keeps its data folder.
    base_dir="$HOME/.velo"
    if [ -e "$HOME/.mtalk" ] && [ ! -d "$HOME/.velo/userdata" ]; then base_dir="$HOME/.mtalk"; fi
  fi
  log_dir="$base_dir/userdata/logs"
  if mkdir -p "$log_dir" 2>/dev/null; then
    fallback_log="$log_dir/mtalk-update.log"
  else
    fallback_log="/tmp/mtalk-update.log"
  fi
  if exec </dev/null >>"$fallback_log" 2>&1; then
    STDIO_REDIRECTED=1
  else
    exec </dev/null >/dev/null 2>&1 || true
    STDIO_REDIRECTED=1
  fi
}
mtalk_log() {
  log_line="[$(date '+%Y-%m-%d %H:%M:%S')] $*"
  # Isolate printf in a subshell so a closed-PTY write failure never poisons the parent shell's stdio buffer.
  if ! (printf '%s\n' "$log_line" 2>/dev/null); then
    mtalk_redirect_broken_stdio
    (printf '%s\n' "$log_line" 2>/dev/null) || true
  fi
}
mtalk_err() {
  log_line="[$(date '+%Y-%m-%d %H:%M:%S')] $*"
  if ! (printf '%s\n' "$log_line" >&2 2>/dev/null); then
    mtalk_redirect_broken_stdio
    (printf '%s\n' "$log_line" >&2 2>/dev/null) || true
  fi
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
mtalk_inode() {
  if [ "$(uname -s)" = Darwin ]; then
    stat -f '%i' "$1" 2>/dev/null || true
  else
    stat -c '%i' "$1" 2>/dev/null || true
  fi
}
mtalk_expected_label() {
  app_ino="$(mtalk_inode "$1")"
  exec_ino="$(mtalk_inode "$1/Contents/MacOS/Velo")"
  if [ -n "$app_ino" ] && [ -n "$exec_ino" ]; then
    printf 'application.com.markwai.velo.%s.%s' "$app_ino" "$exec_ino"
  fi
}
mtalk_launchctl_apps() {
  # Match production com.markwai.velo.<app_ino>.<exec_ino>[.<open -n uuid>] (never com.markwai.velo.dev.*)
  # and normalize away the optional open -n 8-4-4-4-12 UUID suffix without relying on awk interval regexes.
  launchctl list 2>/dev/null | awk '$1 ~ /^[1-9][0-9]*$/ && $3 ~ /^application\.com\.markwai\.velo\.[0-9]+\.[0-9]+(\.[0-9A-Fa-f]+-[0-9A-Fa-f]+-[0-9A-Fa-f]+-[0-9A-Fa-f]+-[0-9A-Fa-f]+)?$/ { n = split($3, p, "."); if (n == 6) { print $1, $3 } else if (n == 7 && split(p[7], u, "-") == 5 && length(u[1]) == 8 && length(u[2]) == 4 && length(u[3]) == 4 && length(u[4]) == 4 && length(u[5]) == 12) { print $1, p[1] "." p[2] "." p[3] "." p[4] "." p[5] "." p[6] } }'
}
mtalk_pid_label() {
  mtalk_launchctl_apps | awk -v p="$1" '$1 == p { print $2; exit }'
}
mtalk_pid_for_label() {
  [ -n "${1:-}" ] || return 0
  mtalk_launchctl_apps | awk -v l="$1" '$2 == l { print $1; exit }'
}
mtalk_live_gui_pids() {
  {
    ls_pid="$(mtalk_gui_pid com.markwai.velo)"
    if [ -n "$ls_pid" ] && [ "$ls_pid" != 0 ] && kill -0 "$ls_pid" 2>/dev/null; then
      printf '%s\n' "$ls_pid"
    fi
    mtalk_launchctl_apps | awk '{ print $1 }' | while read -r lc_pid; do
      if [ -n "$lc_pid" ] && kill -0 "$lc_pid" 2>/dev/null; then
        printf '%s\n' "$lc_pid"
      fi
    done
  } | sort -u
}
mtalk_quit_pid() {
  target_pid="${1:-}"
  direct_term="${2:-0}"
  if [ -z "$target_pid" ] || [ "$target_pid" = 0 ] || ! kill -0 "$target_pid" 2>/dev/null; then
    return 0
  fi
  WAS_RUNNING=1
  GUI_PID="$target_pid"
  # Ignore SIGHUP once quitting Velo so CLI swaps inside a Velo terminal survive PTY close.
  trap '' HUP
  mtalk_log "==> Quitting Velo (pid $target_pid)..."
  if [ "$direct_term" -eq 1 ]; then
    kill -TERM "$target_pid" 2>/dev/null || true
  else
    osascript -e 'ignoring application responses' -e 'tell application id "com.markwai.velo" to quit' -e 'end ignoring' >/dev/null 2>&1 || true
  fi
  i=0
  while kill -0 "$target_pid" 2>/dev/null && [ "$i" -lt 80 ]; do
    if [ "$direct_term" -eq 0 ] && [ "$i" -eq 20 ]; then
      kill -TERM "$target_pid" 2>/dev/null || true
    fi
    sleep 0.25
    i=$((i + 1))
  done
  if kill -0 "$target_pid" 2>/dev/null; then
    mtalk_log "==> Velo (pid $target_pid) still running after 20s; sending SIGKILL..."
    kill -KILL "$target_pid" 2>/dev/null || true
    k=0
    while kill -0 "$target_pid" 2>/dev/null && [ "$k" -lt 12 ]; do
      sleep 0.25
      k=$((k + 1))
    done
  fi
  if kill -0 "$target_pid" 2>/dev/null; then
    mtalk_err "Velo (pid $target_pid) refused to exit."
    return 1
  fi
}
mtalk_quit_all_live() {
  [ "$DESKTOP_VISIBLE" -eq 1 ] || return 0
  round=0
  while [ "$round" -lt 4 ]; do
    live_pids="$(mtalk_live_gui_pids)"
    if [ -z "$live_pids" ]; then
      return 0
    fi
    for live_pid in $live_pids; do
      mtalk_quit_pid "$live_pid" 0
    done
    round=$((round + 1))
  done
  remaining="$(mtalk_live_gui_pids)"
  if [ -n "$remaining" ]; then
    mtalk_err "Velo is still running (pid $remaining); refusing to replace $APP_PATH while active."
    return 1
  fi
}
mtalk_quit_stale_instances() {
  expected_label="${1:-}"
  [ "$DESKTOP_VISIBLE" -eq 1 ] || return 0
  if [ -z "$expected_label" ]; then
    mtalk_err "Missing expected bundle identity for $APP_PATH."
    return 1
  fi
  stale_pids="$(mtalk_launchctl_apps | awk -v e="$expected_label" '$2 != e { print $1 }' | sort -u)"
  for stale_pid in $stale_pids; do
    if kill -0 "$stale_pid" 2>/dev/null; then
      mtalk_log "==> Stopping Velo (pid $stale_pid) still running previous bundle..."
      if ! mtalk_quit_pid "$stale_pid" 1; then
        STALE_QUIT_FAILED=1
        return 1
      fi
    fi
  done
  ls_pid="$(mtalk_gui_pid com.markwai.velo)"
  if [ -n "$ls_pid" ] && [ "$ls_pid" != 0 ] && kill -0 "$ls_pid" 2>/dev/null; then
    ls_label=""
    l_try=0
    while [ "$l_try" -lt 4 ]; do
      ls_label="$(mtalk_pid_label "$ls_pid")"
      [ -n "$ls_label" ] && break
      sleep 0.25
      l_try=$((l_try + 1))
    done
    if [ "$ls_label" = "$expected_label" ]; then
      return 0
    elif [ -n "$ls_label" ]; then
      mtalk_log "==> Stopping Velo (pid $ls_pid) still running previous bundle ($ls_label != $expected_label)..."
      if ! mtalk_quit_pid "$ls_pid" 1; then
        STALE_QUIT_FAILED=1
        return 1
      fi
    else
      mtalk_record_unverified_pid "$ls_pid"
      UNVERIFIED_PID_SEEN=1
      mtalk_err "Velo (pid $ls_pid) bundle identity could not be verified against $expected_label."
      return 1
    fi
  fi
}
mtalk_record_unverified_pid() {
  case " $UNVERIFIED_PIDS " in
    *" $1 "*) ;;
    *) UNVERIFIED_PIDS="$UNVERIFIED_PIDS $1" ;;
  esac
}
mtalk_has_live_unverified_pid() {
  [ "$DESKTOP_VISIBLE" -eq 1 ] || return 1
  for tracked_pid in $UNVERIFIED_PIDS; do
    if kill -0 "$tracked_pid" 2>/dev/null; then
      tracked_label="$(mtalk_pid_label "$tracked_pid")"
      if [ "$tracked_label" != "$EXPECTED_LABEL" ]; then
        return 0
      fi
    fi
  done
  return 1
}
mtalk_verify_tracked_pids() {
  expected_label="${1:-}"
  [ "$DESKTOP_VISIBLE" -eq 1 ] || return 0
  for tracked_pid in $UNVERIFIED_PIDS; do
    if ! kill -0 "$tracked_pid" 2>/dev/null; then
      continue
    fi
    tracked_label="$(mtalk_pid_label "$tracked_pid")"
    if [ "$tracked_label" = "$expected_label" ]; then
      continue
    elif [ -n "$tracked_label" ]; then
      mtalk_log "==> Stopping Velo (pid $tracked_pid) still running previous bundle ($tracked_label != $expected_label)..."
      if ! mtalk_quit_pid "$tracked_pid" 1; then
        STALE_QUIT_FAILED=1
        return 1
      fi
    else
      UNVERIFIED_PID_SEEN=1
      mtalk_err "Velo (pid $tracked_pid) is still running and could not be verified against $expected_label."
      return 1
    fi
  done
}
mtalk_acquire_reclaim_flock() {
  # Flock the installation directory itself so all callers share one lock regardless of HOME or VELO_HOME.
  exec 9<"$(dirname "$APP_PATH")"
  if command -v flock >/dev/null 2>&1; then
    if ! flock -w 10 9; then
      exec 9<&-
      return 1
    fi
  elif command -v perl >/dev/null 2>&1; then
    if ! perl -e 'use Fcntl ":flock"; open(my $fh, "<&=", 9) or exit 2; $SIG{ALRM}=sub{exit 1}; alarm(10); flock($fh, LOCK_EX) or exit 1;' 2>/dev/null; then
      exec 9<&-
      return 1
    fi
  else
    exec 9<&-
    mtalk_err "Could not acquire update lock: neither flock nor perl is available."
    return 1
  fi
}
mtalk_release_reclaim_flock() {
  exec 9<&-
}
mtalk_release_lock() {
  if [ "$LOCK_OWNED" -eq 1 ] && [ -n "$LOCK_DIR" ]; then
    mtalk_acquire_reclaim_flock || true
    lock_holder="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
    if [ -z "$lock_holder" ] || [ "$lock_holder" = "$$" ]; then
      rm -rf "$LOCK_DIR" 2>/dev/null || true
    fi
    LOCK_OWNED=0
    mtalk_release_reclaim_flock
  fi
}
mtalk_acquire_lock() {
  LOCK_DIR="$(dirname "$APP_PATH")/.velo-app-swap.lock"
  # Serialize every lock acquisition and stale-lock check with a kernel flock so reclamation is always exclusive.
  if ! mtalk_acquire_reclaim_flock; then
    mtalk_err "Could not acquire update lock ($LOCK_DIR)."
    return 1
  fi
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    LOCK_OWNED=1
    printf '%s\n' "$$" >"$LOCK_DIR/pid"
    mtalk_release_reclaim_flock
    return 0
  fi
  holder="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
  case "$holder" in
    ''|*[!0-9]*)
      if [ -n "$(find "$LOCK_DIR" -maxdepth 0 -mmin +1 2>/dev/null || true)" ]; then
        mtalk_log "==> Clearing stale update lock ($LOCK_DIR)."
        rm -rf "$LOCK_DIR" 2>/dev/null || true
        if mkdir "$LOCK_DIR" 2>/dev/null; then
          LOCK_OWNED=1
          printf '%s\n' "$$" >"$LOCK_DIR/pid"
          mtalk_release_reclaim_flock
          return 0
        fi
      fi
      mtalk_release_reclaim_flock
      mtalk_err "Another Velo update is already in progress ($LOCK_DIR)."
      return 1
      ;;
    *)
      if kill -0 "$holder" 2>/dev/null; then
        mtalk_release_reclaim_flock
        mtalk_err "Another Velo update is already in progress (pid $holder)."
        return 1
      fi
      mtalk_log "==> Clearing stale update lock from exited pid $holder."
      rm -rf "$LOCK_DIR" 2>/dev/null || true
      if mkdir "$LOCK_DIR" 2>/dev/null; then
        LOCK_OWNED=1
        printf '%s\n' "$$" >"$LOCK_DIR/pid"
        mtalk_release_reclaim_flock
        return 0
      fi
      ;;
  esac
  mtalk_release_reclaim_flock
  mtalk_err "Could not acquire update lock ($LOCK_DIR)."
  return 1
}
mtalk_reopen() {
  old_pid="${1:-}"
  expected_label="${2:-}"
  if [ "$DESKTOP_VISIBLE" -eq 0 ]; then
    mtalk_log "==> Launching Velo (desktop session not visible; skipping pid check)..."
    env -u ELECTRON_RUN_AS_NODE open "$APP_PATH"
    return $?
  fi
  if [ -z "$expected_label" ]; then
    mtalk_err "Missing expected bundle identity for $APP_PATH."
    return 1
  fi
  ready_pid="$(mtalk_pid_for_label "$expected_label")"
  if [ -n "$ready_pid" ] && kill -0 "$ready_pid" 2>/dev/null; then
    mtalk_log "==> Velo already running on new bundle (pid $ready_pid)."
    return 0
  fi
  attempt=1
  while [ "$attempt" -le 4 ]; do
    stale_ls_pid="$(mtalk_gui_pid com.markwai.velo)"
    if [ -n "$stale_ls_pid" ] && [ "$stale_ls_pid" != 0 ] && kill -0 "$stale_ls_pid" 2>/dev/null; then
      mtalk_record_unverified_pid "$stale_ls_pid"
    fi
    use_new_instance=0
    if [ "$attempt" -ge 2 ]; then
      use_new_instance=1
    elif [ -n "$stale_ls_pid" ] && [ "$stale_ls_pid" != 0 ] && ! kill -0 "$stale_ls_pid" 2>/dev/null; then
      # LaunchServices still lists the dead coalition pid; plain open can no-op until it clears.
      use_new_instance=1
    fi
    if [ "$use_new_instance" -eq 1 ]; then
      mtalk_log "==> Launching Velo (attempt $attempt/4 with open -n)..."
      env -u ELECTRON_RUN_AS_NODE open -n "$APP_PATH" || true
    else
      mtalk_log "==> Launching Velo (attempt $attempt/4)..."
      env -u ELECTRON_RUN_AS_NODE open "$APP_PATH" || true
    fi
    j=0
    new_pid=""
    stale_restarted=0
    while [ "$j" -lt 20 ]; do
      label_pid="$(mtalk_pid_for_label "$expected_label")"
      if [ -n "$label_pid" ] && kill -0 "$label_pid" 2>/dev/null; then
        mtalk_log "==> Velo relaunched (pid $label_pid)."
        return 0
      fi
      new_pid="$(mtalk_gui_pid com.markwai.velo)"
      if [ -n "$new_pid" ] && [ "$new_pid" != 0 ] && [ "$new_pid" != "$old_pid" ] && kill -0 "$new_pid" 2>/dev/null; then
        actual_label="$(mtalk_pid_label "$new_pid")"
        if [ "$actual_label" = "$expected_label" ]; then
          mtalk_log "==> Velo relaunched (pid $new_pid)."
          return 0
        elif [ -n "$actual_label" ]; then
          mtalk_log "==> Velo (pid $new_pid) launched with stale bundle ($actual_label != $expected_label); restarting..."
          if ! mtalk_quit_pid "$new_pid" 1; then
            STALE_QUIT_FAILED=1
            mtalk_err "Stale Velo (pid $new_pid) refused to exit."
            return 1
          fi
          old_pid="$new_pid"
          stale_restarted=1
          break
        else
          mtalk_record_unverified_pid "$new_pid"
        fi
      fi
      sleep 0.25
      j=$((j + 1))
    done
    if [ "$stale_restarted" -eq 0 ]; then
      if [ -n "$new_pid" ] && [ "$new_pid" != 0 ] && [ "$new_pid" != "$old_pid" ] && kill -0 "$new_pid" 2>/dev/null; then
        UNVERIFIED_PID_SEEN=1
        mtalk_log "==> Velo (pid $new_pid) could not be verified against $expected_label after attempt $attempt."
      else
        mtalk_log "==> Velo did not register a new pid after attempt $attempt (lsappinfo pid=${new_pid:-none})."
      fi
    fi
    attempt=$((attempt + 1))
  done
  return 1
}
mtalk_swap_cleanup() {
  result=$?
  trap - EXIT INT TERM HUP
  rollback_failed=0
  # Distinguish a completed replacement rename interrupted before INSTALLED=1 from an incomplete swap.
  if [ "$INSTALLED" -eq 0 ] && [ "$SWAP_STARTED" -eq 1 ] && [ -n "$STAGED_APP" ] && [ ! -e "$STAGED_APP" ] && [ -d "$APP_PATH" ]; then
    INSTALLED=1
  fi
  if [ -n "$OLD_APP" ] && [ ! -e "$APP_PATH" ] && [ -d "$OLD_APP" ]; then
    if ! mv "$OLD_APP" "$APP_PATH"; then
      rollback_failed=1
      result=1
      mtalk_err "Couldn't restore $APP_PATH; previous app kept at $OLD_APP."
    fi
  fi
  if [ "$rollback_failed" -eq 0 ] && { [ "$INSTALLED" -eq 0 ] || [ "$KEEP_STAGE_DIR" -eq 0 ]; } && [ -n "$STAGE_DIR" ]; then
    rm -rf "$STAGE_DIR" || true
  elif [ "$INSTALLED" -eq 1 ] && [ "$KEEP_STAGE_DIR" -ne 0 ] && [ -n "$OLD_APP" ] && [ -d "$OLD_APP" ]; then
    mtalk_err "Previous bundle kept at $OLD_APP because verification did not confirm stale instances exited."
  fi
  if [ -n "$UPDATE_TMP_DIR" ]; then rm -rf "$UPDATE_TMP_DIR" || true; fi
  if [ "$result" -ne 0 ] && [ "$INSTALLED" -eq 1 ]; then
    mtalk_err "The new Velo is installed, but a step after that failed (exit $result)."
  elif [ "$rollback_failed" -ne 0 ]; then
    mtalk_err "Velo update failed (exit $result); previous app could not be restored automatically."
  elif [ "$result" -ne 0 ]; then
    mtalk_err "Velo update failed (exit $result); the installed app is unchanged."
    # Reopen only what this script quit; a refusal before that leaves things as they were.
    if [ -d "$APP_PATH" ] && [ "$WAS_RUNNING" -eq 1 ]; then
      mtalk_refresh_ls "$APP_PATH"
      mtalk_reopen "$GUI_PID" "$(mtalk_expected_label "$APP_PATH")" || true
    fi
  fi
  mtalk_release_reclaim_flock
  mtalk_release_lock
  exit "$result"
}
trap mtalk_swap_cleanup EXIT
trap 'exit 1' INT TERM HUP
# Outside the desktop session (such as over SSH) the running app is invisible, so it can't be quit.
if [ -z "$(mtalk_gui_pid com.apple.dock)" ]; then
  if [ "${VELO_ALLOW_NO_DESKTOP_SESSION:-${MTALK_ALLOW_NO_DESKTOP_SESSION:-0}}" != 1 ]; then
    mtalk_err "This shell can't see the Mac's desktop session (for example over SSH), so it can't tell whether Velo is open. Run it on the Mac itself, or quit Velo there and rerun with VELO_ALLOW_NO_DESKTOP_SESSION=1."
    exit 1
  fi
  DESKTOP_VISIBLE=0
fi
mtalk_acquire_lock
STAGE_DIR="$(mktemp -d "$(dirname "$APP_PATH")/.velo-update.XXXXXX")"
# Avoid .app names inside /Applications so LaunchServices never registers transient copies.
STAGED_APP="$STAGE_DIR/staged"
OLD_APP="$STAGE_DIR/previous"
# Copy and clear quarantine before interrupting the running app.
ditto "$SOURCE_APP" "$STAGED_APP"
xattr -cr "$STAGED_APP"
mtalk_quit_all_live
mtalk_log "==> Installing $APP_PATH..."
# Preserve OLD_APP from the moment replacement begins until reopen and stale-process verification finish.
KEEP_STAGE_DIR=1
SWAP_STARTED=1
if [ -e "$APP_PATH" ]; then mv "$APP_PATH" "$OLD_APP"; fi
mv "$STAGED_APP" "$APP_PATH"
INSTALLED=1
EXPECTED_LABEL="$(mtalk_expected_label "$APP_PATH")"
if [ "$DESKTOP_VISIBLE" -eq 1 ] && [ -z "$EXPECTED_LABEL" ]; then
  mtalk_err "Could not determine bundle inode for $APP_PATH; refusing to proceed without bundle verification."
  exit 1
fi
mtalk_quit_stale_instances "$EXPECTED_LABEL"
if [ -n "$UPDATE_TMP_DIR" ]; then
  rm -rf "$UPDATE_TMP_DIR" || true
  UPDATE_TMP_DIR=""
fi
# Refresh LaunchServices synchronously so open launches the new bundle inode rather than a stale deleted one.
mtalk_refresh_ls "$APP_PATH"
SERVICE_RESTART_FAILED=0
SERVICE=""
# A service set up before the rename keeps the former label until the migration re-registers it.
for service_label in com.markwai.velo.service com.markwai.mtalk.service; do
  if launchctl print "gui/$(id -u)/$service_label" >/dev/null 2>&1; then
    SERVICE="gui/$(id -u)/$service_label"
    break
  fi
done
if [ -n "$SERVICE" ]; then
  mtalk_log "==> Restarting the background service..."
  launchctl kickstart -k "$SERVICE" || SERVICE_RESTART_FAILED=1
fi
SHOULD_REOPEN=0
if [ "$REOPEN" = always ] || { [ "$REOPEN" = if-running ] && [ "$WAS_RUNNING" -eq 1 ]; }; then
  SHOULD_REOPEN=1
fi
REOPEN_FAILED=0
if [ "$SHOULD_REOPEN" -eq 1 ]; then
  if ! mtalk_reopen "$GUI_PID" "$EXPECTED_LABEL"; then
    mtalk_err "Couldn't reopen Velo; open it from Applications."
    REOPEN_FAILED=1
  fi
fi
if [ "$REOPEN_FAILED" -eq 0 ]; then
  # Re-verify no stale or unresolved process appeared during reopen before removing OLD_APP.
  mtalk_quit_stale_instances "$EXPECTED_LABEL"
  mtalk_verify_tracked_pids "$EXPECTED_LABEL"
  if [ "$SHOULD_REOPEN" -eq 1 ] && [ "$DESKTOP_VISIBLE" -eq 1 ]; then
    verified_pid="$(mtalk_pid_for_label "$EXPECTED_LABEL")"
    if [ -z "$verified_pid" ] || ! kill -0 "$verified_pid" 2>/dev/null; then
      mtalk_log "==> Newly launched Velo exited during stale-instance cleanup; relaunching..."
      if ! mtalk_reopen "$GUI_PID" "$EXPECTED_LABEL"; then
        mtalk_err "Couldn't reopen Velo; open it from Applications."
        REOPEN_FAILED=1
      else
        mtalk_quit_stale_instances "$EXPECTED_LABEL"
        mtalk_verify_tracked_pids "$EXPECTED_LABEL"
        verified_pid="$(mtalk_pid_for_label "$EXPECTED_LABEL")"
        if [ -z "$verified_pid" ] || ! kill -0 "$verified_pid" 2>/dev/null; then
          mtalk_err "Velo exited immediately after relaunch; open it from Applications."
          REOPEN_FAILED=1
        fi
      fi
    fi
  fi
fi
if [ "$REOPEN_FAILED" -eq 0 ]; then
  KEEP_STAGE_DIR=0
  rm -rf "$OLD_APP" || true
  rm -rf "$STAGE_DIR" || true
  STAGE_DIR=""
elif [ "$STALE_QUIT_FAILED" -eq 0 ] && [ "$UNVERIFIED_PID_SEEN" -eq 0 ] && ! mtalk_has_live_unverified_pid && [ -z "$(mtalk_live_gui_pids)" ]; then
  KEEP_STAGE_DIR=0
  rm -rf "$OLD_APP" || true
  rm -rf "$STAGE_DIR" || true
  STAGE_DIR=""
fi
if [ "$SERVICE_RESTART_FAILED" -ne 0 ]; then
  mtalk_err "Velo updated, but the background service could not restart."
  exit 1
fi
if [ "$REOPEN_FAILED" -ne 0 ]; then
  exit 1
fi
mtalk_log "==> Updated $APP_PATH."
# --- end Velo app swap ---
