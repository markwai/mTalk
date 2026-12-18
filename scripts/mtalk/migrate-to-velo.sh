#!/bin/sh
set -eu
APPS_DIR=${MTALK_APPS_DIR:-/Applications}
HOME_DIR=${MTALK_HOME:-${HOME:-}/.mtalk}
RELEASE=${MTALK_RELEASE:-}
REPO=${MTALK_RELEASE_REPO:-markwai/mTalk}
ARCH=${MTALK_ARCH:-$(uname -m)}
WAIT_SECONDS=${MTALK_MIGRATE_TIMEOUT:-150}
QUIT_WAIT_SECONDS=${MTALK_QUIT_TIMEOUT:-20}
LSREGISTER=${MTALK_LSREGISTER:-/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister}
LOCK_PATH=
LOCK_HELD=0
STAGE_DIR=
STAGING_APP=
BACKUP_DIR=
RETIRE_BASE=
POINTERS_CHANGED=0
ROLLBACK_NEEDED=0
VELO_INSTALLED=0
OLD_VELO_MOVED=
RESTORE_FAILED=0
MTALK_GUI_WAS_RUNNING=0
STDIO_REDIRECTED=0
SERVICE_LABEL=com.markwai.mtalk.service
mtalk_redirect_broken_stdio() {
  [ "$STDIO_REDIRECTED" -eq 0 ] || return 0
  log_dir="$HOME_DIR/userdata/logs"
  if mkdir -p "$log_dir" 2>/dev/null; then
    fallback_log="$log_dir/migrate-to-velo.log"
  else
    fallback_log="${TMPDIR:-.}/migrate-to-velo.log"
  fi
  if exec >>"$fallback_log" 2>&1; then
    STDIO_REDIRECTED=1
  else
    exec >/dev/null 2>&1 || true
    STDIO_REDIRECTED=1
  fi
}
mtalk_log() {
  line="[$(date '+%Y-%m-%d %H:%M:%S')] $*"
  if ! (printf '%s\n' "$line" 2>/dev/null); then
    mtalk_redirect_broken_stdio
    (printf '%s\n' "$line" 2>/dev/null) || true
  fi
}
mtalk_err() {
  line="[$(date '+%Y-%m-%d %H:%M:%S')] $*"
  if ! (printf '%s\n' "$line" >&2 2>/dev/null); then
    mtalk_redirect_broken_stdio
    (printf '%s\n' "$line" >&2 2>/dev/null) || true
  fi
}
fail() { mtalk_err "$*"; exit 1; }
usage() { mtalk_err "Usage: migrate-to-velo.sh [--apps-dir DIR] [--home DIR] [--release TAG]"; }
while [ "$#" -gt 0 ]; do
  case "$1" in
    --apps-dir)
      [ "$#" -ge 2 ] || { usage; exit 2; }; APPS_DIR=$2; shift 2
      ;;
    --home)
      [ "$#" -ge 2 ] || { usage; exit 2; }; HOME_DIR=$2; shift 2
      ;;
    --release)
      [ "$#" -ge 2 ] || { usage; exit 2; }; RELEASE=$2; shift 2
      ;;
    --help|-h)
      usage; exit 0
      ;;
    *)
      usage; exit 2
      ;;
  esac
done
case "$ARCH" in
  arm64|aarch64) ARCH=arm64 ;;
  x86_64|x64) ARCH=x64 ;;
  *) fail "Unsupported macOS architecture: $ARCH" ;;
esac
[ -n "${HOME:-}" ] || fail "HOME is required to locate the launch agent plist."
[ -L "$HOME_DIR" ] && fail "Refusing a symlinked mTalk home: $HOME_DIR"
if [ -d "$APPS_DIR" ]; then APPS_DIR=$(cd "$APPS_DIR" && pwd -P); fi
if [ -d "$HOME_DIR" ]; then
  HOME_DIR=$(cd "$HOME_DIR" && pwd -P)
else
  HOME_DIR=$(dirname "$HOME_DIR")/$(basename "$HOME_DIR")
fi
MTALK_APP="$APPS_DIR/mTalk.app"
VELO_APP="$APPS_DIR/Velo.app"
PLIST_PATH=${MTALK_PLIST:-$HOME/Library/LaunchAgents/$SERVICE_LABEL.plist}
LOCK_PATH="$APPS_DIR/.mtalk-app-swap.lock"
SERVICE_PREFIX="gui/${UID:-$(id -u)}"
SERVICE="$SERVICE_PREFIX/$SERVICE_LABEL"
bundle_id() {
  sed -n '/<key>CFBundleIdentifier<\/key>/{n;s/.*<string>\([^<]*\)<\/string>.*/\1/p;}' "$1/Contents/Info.plist" 2>/dev/null | head -n 1
}
require_bundle() {
  app=$1
  expected=$2
  [ -d "$app" ] || fail "Missing app bundle: $app"
  [ "$(bundle_id "$app")" = "$expected" ] || fail "Unexpected bundle identifier for $app"
}
pointer_paths() {
  for pointer in "$HOME_DIR"/runtime/versions/*/t3; do
    [ -e "$pointer" ] && printf '%s\n' "$pointer"
  done
  for pointer in "$HOME_DIR/runtime/launcher/t3" "$HOME_DIR/bin/mtalk"; do
    [ -e "$pointer" ] && printf '%s\n' "$pointer"
  done
}
pointer_state() {
  POINTER_COUNT=0
  POINTER_MISMATCH=0
  POINTER_UNKNOWN=0
  POINTER_CANDIDATE=
  while IFS= read -r pointer; do
    [ -n "$pointer" ] || continue
    POINTER_COUNT=$((POINTER_COUNT + 1))
    if grep -Fq mTalk.app "$pointer" 2>/dev/null && ! grep -Fq Velo.app "$pointer" 2>/dev/null; then
      POINTER_VALUE=mTalk
    elif grep -Fq Velo.app "$pointer" 2>/dev/null && ! grep -Fq mTalk.app "$pointer" 2>/dev/null; then
      POINTER_VALUE=Velo
    else
      POINTER_VALUE=unknown
      POINTER_UNKNOWN=1
    fi
    if [ -z "$POINTER_CANDIDATE" ]; then
      POINTER_CANDIDATE=$POINTER_VALUE
    elif [ "$POINTER_CANDIDATE" != "$POINTER_VALUE" ]; then
      POINTER_MISMATCH=$((POINTER_MISMATCH + 1))
    fi
  done <<EOF_POINTERS
$(pointer_paths)
EOF_POINTERS
  if [ "$POINTER_COUNT" -eq 0 ]; then
    POINTER_TARGET=none
  elif [ "$POINTER_UNKNOWN" -ne 0 ]; then
    POINTER_TARGET=unknown
  elif [ "$POINTER_MISMATCH" -ne 0 ]; then
    POINTER_TARGET=mixed
  else
    POINTER_TARGET=$POINTER_CANDIDATE
  fi
}
service_pid() {
  launchctl print "$1" 2>/dev/null | sed -n 's/.*pid = \([0-9][0-9]*\).*/\1/p' | head -n 1 || true
}
service_label_from_plist() { sed -n '/<key>Label<\/key>/{n;s/.*<string>\([^<]*\)<\/string>.*/\1/p;}' "$PLIST_PATH" 2>/dev/null | head -n 1 || true; }
if [ -n "${T3_BOOT_SERVICE_UNIT:-}" ] || [ -n "${T3_SERVICE_LAUNCHER_CONTEXT:-}" ] || [ -n "${MTALK_SERVICE_CONTEXT:-}" ]; then
  fail "Run the migration from Terminal.app, not from the mTalk background service."
fi
SERVICE_PID=$(service_pid "$SERVICE")
ancestor=${PPID:-}
while [ -n "$SERVICE_PID" ] && [ -n "$ancestor" ] && [ "$ancestor" -gt 1 ] 2>/dev/null; do
  [ "$ancestor" != "$SERVICE_PID" ] || fail "Run the migration from Terminal.app, not from the mTalk background service."
  next=$(ps -o ppid= -p "$ancestor" 2>/dev/null | tr -d ' ' || true)
  [ "$next" != "$ancestor" ] || break
  ancestor=$next
done
release_lock() {
  if [ "$LOCK_HELD" -eq 1 ]; then
    holder=$(cat "$LOCK_PATH/pid" 2>/dev/null || true)
    if [ -z "$holder" ] || [ "$holder" = "$$" ]; then
      rm -rf "$LOCK_PATH" 2>/dev/null || true
    fi
    LOCK_HELD=0
  fi
}
acquire_lock() {
  if mkdir "$LOCK_PATH" 2>/dev/null; then
    LOCK_HELD=1
    printf '%s\n' "$$" >"$LOCK_PATH/pid"
    return 0
  fi
  holder=$(cat "$LOCK_PATH/pid" 2>/dev/null || true)
  case "$holder" in
    ''|*[!0-9]*)
      if [ -n "$(find "$LOCK_PATH" -maxdepth 0 -mmin +1 2>/dev/null || true)" ]; then
        mtalk_log "Clearing stale updater lock ($LOCK_PATH)."
        rm -rf "$LOCK_PATH" 2>/dev/null || true
      else
        fail "Another mTalk updater is already running ($LOCK_PATH)."
      fi
      ;;
    *)
      if kill -0 "$holder" 2>/dev/null; then
        fail "Another mTalk updater is already running (pid $holder)."
      fi
      mtalk_log "Clearing stale updater lock from exited pid $holder."
      rm -rf "$LOCK_PATH" 2>/dev/null || true
      ;;
  esac
  mkdir "$LOCK_PATH" || fail "Could not acquire updater lock ($LOCK_PATH)."
  LOCK_HELD=1
  printf '%s\n' "$$" >"$LOCK_PATH/pid"
}
sweep_stale_stages() {
  for path in "$APPS_DIR"/.velo-staging-* "$HOME_DIR"/stage/.velo-migrate.*; do
    [ -e "$path" ] || continue
    pid=${path##*[.-]}
    case "$pid" in
      ''|*[!0-9]*) continue ;;
    esac
    if ! kill -0 "$pid" 2>/dev/null; then
      mtalk_log "Removing stale migration stage $path."
      rm -rf "$path" 2>/dev/null || true
    fi
  done
}
restore_file() {
  source=$1
  destination=$2
  if [ -e "$source" ]; then
    mkdir -p "$(dirname "$destination")"
    temporary=$(mktemp "${destination}.restore.XXXXXX") || return 1
    if ! cp -p "$source" "$temporary"; then
      rm -f "$temporary" || true
      return 1
    fi
    mv -f "$temporary" "$destination" || { rm -f "$temporary" || true; return 1; }
  else
    rm -f "$destination" || return 1
  fi
}
restore_runtime() {
  source="$BACKUP_DIR/runtime"
  live="$HOME_DIR/runtime"
  parent=$(dirname "$live")
  temporary=$(mktemp -d "$parent/.runtime-restore-XXXXXX") || return 1
  old="$parent/.runtime-old-$$"
  if [ -e "$source" ] && ! cp -R "$source" "$temporary/runtime"; then
    rm -rf "$temporary" || true
    return 1
  fi
  if [ -e "$live" ] && ! mv "$live" "$old"; then
    rm -rf "$temporary" || true
    return 1
  fi
  if [ -e "$source" ] && ! mv "$temporary/runtime" "$live"; then
    [ -e "$old" ] && mv "$old" "$live" || true
    rm -rf "$temporary" || true
    return 1
  fi
  rm -rf "$temporary" || true
  rm -rf "$old" || true
}
paths_match() {
  source=$1
  destination=$2
  if [ -e "$source" ]; then
    [ -e "$destination" ] || return 1
    if [ -d "$source" ]; then
      diff -rq "$source" "$destination" >/dev/null 2>&1
    else
      cmp -s "$source" "$destination"
    fi
  else
    [ ! -e "$destination" ]
  fi
}
restore_pointers() {
  RESTORE_FAILED=0
  restore_runtime || RESTORE_FAILED=1
  restore_file "$BACKUP_DIR/bin-mtalk" "$HOME_DIR/bin/mtalk" || RESTORE_FAILED=1
  restore_file "$BACKUP_DIR/service.plist" "$PLIST_PATH" || RESTORE_FAILED=1
  paths_match "$BACKUP_DIR/runtime" "$HOME_DIR/runtime" || RESTORE_FAILED=1
  paths_match "$BACKUP_DIR/bin-mtalk" "$HOME_DIR/bin/mtalk" || RESTORE_FAILED=1
  paths_match "$BACKUP_DIR/service.plist" "$PLIST_PATH" || RESTORE_FAILED=1
  [ "$RESTORE_FAILED" -eq 0 ]
}
backup_pointers() {
  mkdir -p "$RETIRE_BASE"
  if [ -d "$HOME_DIR/runtime" ]; then cp -R "$HOME_DIR/runtime" "$BACKUP_DIR/runtime"; fi
  if [ -e "$HOME_DIR/bin/mtalk" ]; then cp -p "$HOME_DIR/bin/mtalk" "$BACKUP_DIR/bin-mtalk"; fi
  if [ -e "$PLIST_PATH" ]; then cp -p "$PLIST_PATH" "$BACKUP_DIR/service.plist"; fi
}
mtalk_gui_pid() {
  lsappinfo info -only pid -app com.markwai.mtalk 2>/dev/null |
    sed -n 's/.*pid[[:space:]]*=[[:space:]]*\([0-9][0-9]*\).*/\1/p' | head -n 1 || true
}
mtalk_expected_label() {
  app=$1
  app_ino=$(stat -f '%i' "$app" 2>/dev/null || stat -c '%i' "$app" 2>/dev/null || true)
  app_name=$(basename "$app" .app)
  executable="$app/Contents/MacOS/$app_name"
  if [ -e "$executable" ]; then
    exec_ino=$(stat -f '%i' "$executable" 2>/dev/null || stat -c '%i' "$executable" 2>/dev/null || true)
    if [ -n "$app_ino" ] && [ -n "$exec_ino" ]; then
      printf 'application.com.markwai.mtalk.%s.%s\n' "$app_ino" "$exec_ino"
    fi
  fi
}
mtalk_live_pids() {
  {
    gui_pid=$(mtalk_gui_pid)
    if [ -n "$gui_pid" ] && [ "$gui_pid" != 0 ] && kill -0 "$gui_pid" 2>/dev/null; then
      printf '%s\n' "$gui_pid"
    fi
    if command -v launchctl >/dev/null 2>&1; then
      for app in "$MTALK_APP" "$VELO_APP"; do
        [ -e "$app" ] || continue
        for label in $(mtalk_expected_label "$app"); do
          launchctl list 2>/dev/null | awk -v wanted="$label" '$3 == wanted { print $1 }' |
            while IFS= read -r pid; do
              [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && printf '%s\n' "$pid"
            done
        done
      done
    fi
  } | awk '/^[1-9][0-9]*$/' | sort -u
}
run_with_timeout() {
  seconds=$1
  shift
  if command -v timeout >/dev/null 2>&1; then
    timeout "$seconds" "$@"
  else
    perl -e '$SIG{ALRM}=sub { exit 124 }; alarm shift; exec @ARGV' "$seconds" "$@"
  fi
}
mtalk_quit_all_live() {
  live_pids=$(mtalk_live_pids)
  [ -n "$live_pids" ] || return 0
  MTALK_GUI_WAS_RUNNING=1
  run_with_timeout 10 osascript \
    -e 'ignoring application responses' \
    -e 'tell application id "com.markwai.mtalk" to quit' \
    -e 'end ignoring' >/dev/null 2>&1 || true
  deadline=$(( $(date +%s) + QUIT_WAIT_SECONDS ))
  term_sent=0
  while [ "$(date +%s)" -lt "$deadline" ]; do
    remaining=$(mtalk_live_pids)
    [ -n "$remaining" ] || return 0
    if [ "$term_sent" -eq 0 ] && [ "$(date +%s)" -ge $((deadline - QUIT_WAIT_SECONDS + 5)) ]; then
      for pid in $remaining; do kill -TERM "$pid" 2>/dev/null || true; done
      term_sent=1
    fi
    sleep 1
  done
  remaining=$(mtalk_live_pids)
  if [ -n "$remaining" ]; then
    mtalk_log "mTalk is still running (pid $remaining); sending SIGKILL."
    for pid in $remaining; do kill -KILL "$pid" 2>/dev/null || true; done
    kill_deadline=$(( $(date +%s) + 5 ))
    while [ "$(date +%s)" -lt "$kill_deadline" ] && [ -n "$(mtalk_live_pids)" ]; do sleep 1; done
  fi
  remaining=$(mtalk_live_pids)
  [ -z "$remaining" ] || { mtalk_err "mTalk is still running (pid $remaining); refusing to switch bundles."; return 1; }
}
run_version_check() { run_with_timeout 30 "$1" --version >/dev/null 2>&1; }
verify_velo() {
  [ -d "$1" ] || return 1
  [ "$(bundle_id "$1")" = com.markwai.mtalk ] || return 1
  [ -x "$1/Contents/MacOS/Velo" ] || return 1
  run_version_check "$1/Contents/MacOS/Velo"
}
runtime_field() {
  key=$1
  runtime_file=$2
  value=
  if command -v plutil >/dev/null 2>&1; then
    value=$(plutil -extract "$key" raw -o - "$runtime_file" 2>/dev/null || true)
  fi
  if [ -n "$value" ]; then
    printf '%s\n' "$value"
    return 0
  fi
  ELECTRON_RUN_AS_NODE=1 "$VELO_EXEC" -e 'const fs=require("fs"); const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(String(d[process.argv[2]] ?? ""));' "$runtime_file" "$key" 2>/dev/null || true
}
velo_migration_head() {
  executable=$1
  entry=$2
  head=$(ELECTRON_RUN_AS_NODE=1 "$executable" "$entry" __adopt-app --base-dir "$HOME_DIR" --print-migration-level 2>/dev/null | tr -d '[:space:]' || true)
  case "$head" in
    ''|*[!0-9]*) return 1 ;;
    *) printf '%s\n' "$head" ;;
  esac
}
check_database_gate() {
  database="$HOME_DIR/userdata/statev2.sqlite"
  [ -f "$database" ] || fail "Could not find the mTalk database at $database. Update mTalk to the latest release first (Settings → Updates), then re-run."
  db_head=$(sqlite3 -readonly "$database" 'SELECT COALESCE(MAX(migration_id), 0) FROM effect_sql_migrations;' 2>/dev/null | tr -d '[:space:]' || true)
  case "$db_head" in
    ''|*[!0-9]*) fail "Could not read the mTalk database migration level at $database." ;;
  esac
  if [ "$db_head" -lt "$VELO_MIGRATION_HEAD" ]; then
    fail "Update mTalk to the latest release first (Settings → Updates), then re-run."
  fi
  if [ "$db_head" -gt "$VELO_MIGRATION_HEAD" ]; then
    fail "The mTalk database has migration $db_head, but this Velo release only knows through $VELO_MIGRATION_HEAD. Install a newer Velo release, then re-run."
  fi
}
mtalk_service_install_command() {
  printf "ELECTRON_RUN_AS_NODE=1 '%s' '%s' service install" "$1/Contents/MacOS/mTalk" "$1/Contents/Resources/app.asar/apps/server/dist/bin.mjs"
}
mtalk_recovery_hint() {
  mtalk_err "${1:-Velo is not ready.} Leave both bundles and the Velo pointers in place, then re-run the migration command. If Velo remains broken, run $(mtalk_service_install_command "$MTALK_APP") and reopen mTalk. This recovery only works while Velo has not added newer database migrations."
}
acquire_lock
sweep_stale_stages
on_exit() {
  status=$?
  trap '' INT TERM HUP
  trap - EXIT
  if [ "$status" -ne 0 ] && [ "$ROLLBACK_NEEDED" -eq 1 ] && [ "$POINTERS_CHANGED" -eq 1 ]; then
    mtalk_err "Migration failed before the service restart. Restoring the mTalk runtime, plist, and launchers."
    if restore_pointers; then
      if [ "$VELO_INSTALLED" -eq 1 ]; then
        if [ -e "$VELO_APP" ]; then rm -rf "$VELO_APP" 2>/dev/null || RESTORE_FAILED=1; fi
        if [ -n "$OLD_VELO_MOVED" ] && [ -e "$OLD_VELO_MOVED" ]; then
          mv "$OLD_VELO_MOVED" "$VELO_APP" || RESTORE_FAILED=1
        fi
      elif [ -n "$OLD_VELO_MOVED" ] && [ -e "$OLD_VELO_MOVED" ]; then
        mv "$OLD_VELO_MOVED" "$VELO_APP" || RESTORE_FAILED=1
      fi
      if [ "$RESTORE_FAILED" -eq 0 ] && [ -f "$PLIST_PATH" ]; then
        SERVICE_LABEL=$(service_label_from_plist)
        SERVICE="$SERVICE_PREFIX/${SERVICE_LABEL:-com.markwai.mtalk.service}"
        launchctl kickstart -k "$SERVICE" >/dev/null 2>&1 || true
      fi
    else
      RESTORE_FAILED=1
    fi
    if [ "$MTALK_GUI_WAS_RUNNING" -eq 1 ] && [ -e "$MTALK_APP" ] && [ "$RESTORE_FAILED" -eq 0 ]; then
      open "$MTALK_APP" >/dev/null 2>&1 || true
    fi
    if [ "$RESTORE_FAILED" -ne 0 ]; then
      mtalk_err "Could not restore every pointer. Velo.app and the backup were kept. Backup: ${BACKUP_DIR:-unknown}. Restore that backup manually before restarting the service."
    fi
  elif [ "$status" -ne 0 ] && [ "$ROLLBACK_NEEDED" -eq 1 ] && [ "$POINTERS_CHANGED" -eq 0 ]; then
    if [ -n "$OLD_VELO_MOVED" ] && [ -e "$OLD_VELO_MOVED" ]; then
      mv "$OLD_VELO_MOVED" "$VELO_APP" || RESTORE_FAILED=1
    fi
    if [ "$VELO_INSTALLED" -eq 1 ] && [ -z "$OLD_VELO_MOVED" ] && [ -e "$VELO_APP" ]; then
      rm -rf "$VELO_APP" 2>/dev/null || RESTORE_FAILED=1
    fi
  fi
  if [ -n "$STAGE_DIR" ]; then rm -rf "$STAGE_DIR" 2>/dev/null || true; fi
  if [ -n "$STAGING_APP" ]; then rm -rf "$STAGING_APP" 2>/dev/null || true; fi
  release_lock
  exit "$status"
}
trap on_exit EXIT
trap 'exit 130' INT TERM HUP
pointer_state
if [ "$POINTER_TARGET" = unknown ]; then
  fail "The service pointers contain an unrecognised bundle path. Refusing to migrate."
fi
if [ -e "$VELO_APP" ]; then require_bundle "$VELO_APP" com.markwai.mtalk; fi
if [ -e "$VELO_APP" ] && [ ! -e "$MTALK_APP" ]; then
  if [ "$POINTER_TARGET" = Velo ] && [ "$POINTER_COUNT" -ge 3 ] && verify_velo "$VELO_APP"; then
    mtalk_log "already migrated: Velo.app is installed and the service pointers already name it."
    exit 0
  fi
  fail "Velo.app exists without a complete migration. Reinstall a valid Velo bundle, then re-run the command."
fi
[ -e "$MTALK_APP" ] || fail "Missing app bundle: $MTALK_APP"
require_bundle "$MTALK_APP" com.markwai.mtalk
VELO_NEEDS_INSTALL=1
if [ -e "$VELO_APP" ]; then
  if verify_velo "$VELO_APP"; then
    VELO_NEEDS_INSTALL=0
  elif [ "$POINTER_TARGET" = Velo ]; then
    fail "Velo.app is broken while the service pointers already name it. Re-run the migration command after installing a valid Velo bundle."
  else
    mtalk_log "Existing Velo.app failed validation. Downloading a fresh bundle."
  fi
fi
if [ "$VELO_NEEDS_INSTALL" -eq 1 ]; then
  case "$RELEASE" in
    "")
      release_json=$(curl -fsSL "https://api.github.com/repos/$REPO/releases?per_page=100" 2>/dev/null || true)
      RELEASE=$(printf '%s\n' "$release_json" | grep -Eo '"tag_name"[[:space:]]*:[[:space:]]*"fleet-[^"]+"' | head -n 1 | sed -E 's/.*"(fleet-[^"]+)"/\1/' || true)
      [ -n "$RELEASE" ] || fail "Could not find a fleet-* release for $REPO."
      ;;
  esac
  case "$RELEASE" in
    http://*|https://*|file://*) RELEASE_BASE=$RELEASE ;;
    *) RELEASE_BASE=${MTALK_RELEASE_BASE_URL:-https://github.com/$REPO/releases/download/$RELEASE} ;;
  esac
  ARCHIVE="Velo-darwin-$ARCH.tar.gz"
  mkdir -p "$HOME_DIR/stage"
  STAGE_DIR="$HOME_DIR/stage/.velo-migrate.$$"
  mkdir "$STAGE_DIR" || fail "Could not create a migration stage."
  mtalk_log "Downloading $ARCHIVE from $RELEASE..."
  curl -fsSL "$RELEASE_BASE/$ARCHIVE" -o "$STAGE_DIR/$ARCHIVE" 2>/dev/null || fail "Could not download $ARCHIVE."
  curl -fsSL "$RELEASE_BASE/SHA256SUMS" -o "$STAGE_DIR/SHA256SUMS" 2>/dev/null || fail "Could not download SHA256SUMS."
  expected=$(grep -E "[[:space:]]$ARCHIVE$" "$STAGE_DIR/SHA256SUMS" | awk '{print $1}' | head -n 1 || true)
  [ -n "$expected" ] || fail "SHA256SUMS did not list $ARCHIVE."
  actual=$(shasum -a 256 "$STAGE_DIR/$ARCHIVE" | awk '{print $1}')
  [ "$expected" = "$actual" ] || fail "Checksum verification failed for $ARCHIVE."
  tar -xzf "$STAGE_DIR/$ARCHIVE" -C "$STAGE_DIR" 2>/dev/null || fail "Could not extract $ARCHIVE."
  EXTRACTED_APP="$STAGE_DIR/Velo.app"
  require_bundle "$EXTRACTED_APP" com.markwai.mtalk
  codesign --verify --deep --strict "$EXTRACTED_APP" >/dev/null 2>&1 || fail "Code-signature verification failed for Velo.app."
  VELO_SOURCE="$EXTRACTED_APP"
else
  VELO_SOURCE="$VELO_APP"
fi
VELO_EXEC="$VELO_SOURCE/Contents/MacOS/Velo"
VELO_ENTRY="$VELO_SOURCE/Contents/Resources/app.asar/apps/server/dist/bin.mjs"
verify_velo "$VELO_SOURCE" || fail "Velo.app failed validation before the database safety gate."
VELO_MIGRATION_HEAD=$(velo_migration_head "$VELO_EXEC" "$VELO_ENTRY") || fail "Could not read Velo's migration level from the bundle."
check_database_gate
TIMESTAMP=$(date '+%Y%m%d-%H%M%S')
RETIRE_BASE="$HOME_DIR/stage/retired.noindex/$TIMESTAMP"
BACKUP_DIR="$RETIRE_BASE"
mkdir -p "$HOME_DIR/stage" "$RETIRE_BASE"
backup_pointers
ROLLBACK_NEEDED=1
if [ "$VELO_NEEDS_INSTALL" -eq 1 ]; then
  if [ -e "$VELO_APP" ]; then
    OLD_VELO_MOVED="$STAGE_DIR/previous-Velo.app"
    mv "$VELO_APP" "$OLD_VELO_MOVED" || fail "Could not stage the previous Velo.app."
  fi
  STAGING_APP="$APPS_DIR/.velo-staging-$$"
  rm -rf "$STAGING_APP" 2>/dev/null || true
  if ! ditto "$VELO_SOURCE" "$STAGING_APP" >/dev/null 2>&1; then
    rm -rf "$STAGING_APP" 2>/dev/null || true
    fail "Could not stage Velo.app."
  fi
  if ! xattr -cr "$STAGING_APP" >/dev/null 2>&1; then
    rm -rf "$STAGING_APP" 2>/dev/null || true
    fail "Could not clear Velo.app quarantine attributes."
  fi
  if ! mv "$STAGING_APP" "$VELO_APP" 2>/dev/null; then
    rm -rf "$STAGING_APP" 2>/dev/null || true
    fail "Could not install Velo.app alongside mTalk.app."
  fi
  STAGING_APP=
  VELO_INSTALLED=1
  VELO_EXEC="$VELO_APP/Contents/MacOS/Velo"
  VELO_ENTRY="$VELO_APP/Contents/Resources/app.asar/apps/server/dist/bin.mjs"
fi
if [ "$POINTER_TARGET" != Velo ]; then
  VERSION_DIR_COUNT=0
  for version_dir in "$HOME_DIR"/runtime/versions/*; do
    [ -d "$version_dir" ] || continue
    VERSION_DIR_COUNT=$((VERSION_DIR_COUNT + 1))
  done
  if [ "$VERSION_DIR_COUNT" -gt 1 ]; then
    mtalk_log "Multiple runtime versions are present. Rewriting the version selected by the service plist and leaving inactive versions in place."
  fi
  ADOPT_LOG="$HOME_DIR/stage/velo-migrate.log"
  : >>"$ADOPT_LOG" 2>/dev/null || true
  POINTERS_CHANGED=1
  if ! ELECTRON_RUN_AS_NODE=1 "$VELO_EXEC" "$VELO_ENTRY" __adopt-app --base-dir "$HOME_DIR" >>"$ADOPT_LOG" 2>&1; then
    fail "Velo could not adopt the mTalk home. See $ADOPT_LOG."
  fi
fi
mtalk_quit_all_live || fail "Could not quit mTalk.app before switching the service."
if [ -f "$PLIST_PATH" ]; then
  SERVICE_LABEL=$(service_label_from_plist)
  [ -n "$SERVICE_LABEL" ] || fail "The mTalk service plist has no launchd label."
  SERVICE="$SERVICE_PREFIX/$SERVICE_LABEL"
  BEFORE_PID=$(service_pid "$SERVICE")
  ROLLBACK_NEEDED=0
  if ! launchctl kickstart -k "$SERVICE" >/dev/null 2>&1; then
    mtalk_recovery_hint "Could not restart the Velo service."
    fail "Could not restart the Velo service."
  fi
  deadline=$(( $(date +%s) + WAIT_SECONDS ))
  ready=0
  while [ "$(date +%s)" -lt "$deadline" ]; do
    AFTER_PID=$(service_pid "$SERVICE")
    if [ -n "$AFTER_PID" ] && [ "$AFTER_PID" != "$BEFORE_PID" ] && [ -f "$HOME_DIR/userdata/server-runtime.json" ]; then
      RUNTIME_FILE="$HOME_DIR/userdata/server-runtime.json"
      OWNER_PID=$(runtime_field pid "$RUNTIME_FILE")
      ORIGIN=$(runtime_field origin "$RUNTIME_FILE")
      SERVICE_MANAGED=$(runtime_field serviceManaged "$RUNTIME_FILE")
      OWNER_PPID=$(ps -o ppid= -p "$OWNER_PID" 2>/dev/null | tr -d ' ' || true)
      case "$ORIGIN" in
        http://127.0.0.1:*|http://localhost:*|http://\[::1\]:*) LOCAL_ORIGIN=1 ;;
        *) LOCAL_ORIGIN=0 ;;
      esac
      if [ "$SERVICE_MANAGED" = true ] && [ "$LOCAL_ORIGIN" -eq 1 ] && [ -n "$OWNER_PID" ] && kill -0 "$OWNER_PID" 2>/dev/null && [ "$OWNER_PPID" = "$AFTER_PID" ]; then
        if curl -fsS --max-time 2 "${ORIGIN%/}/.well-known/oauth-authorization-server" >/dev/null 2>&1; then
          ready=1
          break
        fi
      fi
    fi
    sleep 1
  done
  if [ "$ready" -ne 1 ]; then
    mtalk_recovery_hint "Velo did not become ready."
    fail "Velo service did not become ready after launchd restarted it."
  fi
else
  mtalk_log "No mTalk service plist found. Skipping service restart."
fi
ROLLBACK_NEEDED=0
RETIRED_APP="$RETIRE_BASE/mTalk.app"
if ! mv "$MTALK_APP" "$RETIRED_APP"; then
  mtalk_recovery_hint "Velo is installed, but mTalk.app could not be moved aside."
  fail "Could not retire mTalk.app after Velo became ready."
fi
"$LSREGISTER" -u "$RETIRED_APP" >/dev/null 2>&1 || true
open "$VELO_APP" >/dev/null 2>&1 || true
mtalk_log "Migration complete. Velo is at $VELO_APP and the old app is retained at $RETIRED_APP."
mtalk_log "Manual recovery only if Velo has not added newer database migrations: retained executable '$RETIRED_APP/Contents/MacOS/mTalk'; move '$RETIRED_APP' to '$MTALK_APP', then run $(mtalk_service_install_command "$MTALK_APP") and open '$MTALK_APP'."
