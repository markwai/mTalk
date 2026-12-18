#!/bin/sh
# One-time move of a Mac from mTalk (bundle com.markwai.mtalk, at mTalk.app or an early Velo.app) to
# Velo (bundle com.markwai.velo). Run it from Terminal.app:
#   curl -fsSL https://raw.githubusercontent.com/markwai/mTalk/main/scripts/mtalk/migrate-to-velo.sh | bash
# Add `-s -- --move-home` to also rename the data folder ~/.mtalk to ~/.velo.
#
# Order matters. Everything that can fail without touching the install runs first. Then the app
# and its service stop, the bundle, launchers and launch agent change while nothing runs, and Velo
# starts. A failure before Velo starts restores the old install; after that nothing is rolled back,
# because Velo may have upgraded the database. The old app is kept, never deleted.
set -eu
env_value() {
  eval "value=\${VELO_$1:-\${MTALK_$1:-}}"
  printf '%s' "$value"
}
OLD_BUNDLE_ID=com.markwai.mtalk
NEW_BUNDLE_ID=com.markwai.velo
OLD_SERVICE_LABEL=com.markwai.mtalk.service
NEW_SERVICE_LABEL=com.markwai.velo.service
APPS_DIR=$(env_value APPS_DIR)
APPS_DIR=${APPS_DIR:-/Applications}
HOME_DIR=$(env_value HOME)
RELEASE=$(env_value RELEASE)
REPO=$(env_value RELEASE_REPO)
REPO=${REPO:-markwai/mTalk}
ARCH=$(env_value ARCH)
ARCH=${ARCH:-$(uname -m)}
WAIT_SECONDS=$(env_value MIGRATE_TIMEOUT)
WAIT_SECONDS=${WAIT_SECONDS:-150}
QUIT_WAIT_SECONDS=$(env_value QUIT_TIMEOUT)
QUIT_WAIT_SECONDS=${QUIT_WAIT_SECONDS:-20}
# launchd waits ExitTimeOut (90s) for the service before it kills it.
STOP_WAIT_SECONDS=$(env_value STOP_TIMEOUT)
STOP_WAIT_SECONDS=${STOP_WAIT_SECONDS:-120}
LSREGISTER=$(env_value LSREGISTER)
LSREGISTER=${LSREGISTER:-/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister}
MOVE_HOME=0
LOCKS_HELD=
STAGE_DIR=
STAGING_APP=
BACKUP_DIR=
POINTERS_CHANGED=0
ROLLBACK_NEEDED=0
VELO_INSTALLED=0
OLD_VELO_MOVED=
HOME_MOVED_FROM=
RESTORE_FAILED=0
GUI_WAS_RUNNING=0
SERVICES_STOPPED=
STDIO_REDIRECTED=0
mtalk_redirect_broken_stdio() {
  [ "$STDIO_REDIRECTED" -eq 0 ] || return 0
  log_dir="$HOME_DIR/userdata/logs"
  if [ -d "$HOME_DIR" ] && mkdir -p "$log_dir" 2>/dev/null; then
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
usage() { mtalk_err "Usage: migrate-to-velo.sh [--apps-dir DIR] [--home DIR] [--release TAG] [--move-home]"; }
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
    --move-home)
      MOVE_HOME=1; shift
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
LEGACY_HOME="$HOME/.mtalk"
CURRENT_HOME="$HOME/.velo"
# A --move-home run keeps this in the data folder from just before the rename until the old path
# links to the new one, so the next run finishes a run stopped in between.
HOME_MOVE_MARKER=stage/velo-home-move
if [ -z "$HOME_DIR" ]; then
  # The same rule the app uses: an install from before the rename keeps its data folder.
  HOME_DIR=$CURRENT_HOME
  if [ -e "$LEGACY_HOME" ] && [ ! -d "$CURRENT_HOME/userdata" ]; then HOME_DIR=$LEGACY_HOME; fi
fi
[ -L "$HOME_DIR" ] && fail "Refusing a symlinked data folder: $HOME_DIR"
HOME_DIR_AS_GIVEN=$HOME_DIR
if [ -d "$APPS_DIR" ]; then APPS_DIR=$(cd "$APPS_DIR" && pwd -P); fi
if [ -d "$HOME_DIR" ]; then
  HOME_DIR=$(cd "$HOME_DIR" && pwd -P)
else
  HOME_DIR=$(dirname "$HOME_DIR")/$(basename "$HOME_DIR")
fi
MTALK_APP="$APPS_DIR/mTalk.app"
VELO_APP="$APPS_DIR/Velo.app"
AGENTS_DIR="$HOME/Library/LaunchAgents"
OLD_PLIST="$AGENTS_DIR/$OLD_SERVICE_LABEL.plist"
NEW_PLIST="$AGENTS_DIR/$NEW_SERVICE_LABEL.plist"
SERVICE_PREFIX="gui/${UID:-$(id -u)}"
bundle_id() {
  sed -n '/<key>CFBundleIdentifier<\/key>/{n;s/.*<string>\([^<]*\)<\/string>.*/\1/p;}' "$1/Contents/Info.plist" 2>/dev/null | head -n 1
}
# The staged copy lives in the data folder, so every path into it follows a renamed folder.
set_home_paths() {
  RETIRE_ROOT="$HOME_DIR/stage/retired.noindex"
  BACKUP_DIR="$RETIRE_ROOT/$TIMESTAMP"
  ADOPT_LOG="$HOME_DIR/stage/velo-migrate.log"
}
pointer_paths() {
  for pointer in "$HOME_DIR"/runtime/versions/*/t3; do
    [ -e "$pointer" ] && printf '%s\n' "$pointer"
  done
  for pointer in "$HOME_DIR/runtime/launcher/t3" "$HOME_DIR/bin/mtalk" "$HOME_DIR/bin/velo"; do
    [ -e "$pointer" ] && printf '%s\n' "$pointer"
  done
}
# Launchers that name a bundle this script does not manage belong to another install.
pointers_recognised() {
  while IFS= read -r pointer; do
    [ -n "$pointer" ] || continue
    grep -Fq "$MTALK_APP" "$pointer" 2>/dev/null || grep -Fq "$VELO_APP" "$pointer" 2>/dev/null || return 1
  done <<EOF_POINTERS
$(pointer_paths)
EOF_POINTERS
}
service_pid() {
  launchctl print "$SERVICE_PREFIX/$1" 2>/dev/null | sed -n 's/.*pid = \([0-9][0-9]*\).*/\1/p' | head -n 1 || true
}
service_loaded() { launchctl print "$SERVICE_PREFIX/$1" >/dev/null 2>&1; }
# After --move-home the old path links to the data folder, and files written before still name it.
legacy_home_links_here() {
  [ -L "$LEGACY_HOME" ] && [ "$(cd "$LEGACY_HOME" 2>/dev/null && pwd -P)" = "$HOME_DIR" ]
}
plist_serves_home() {
  [ -f "$1" ] || return 1
  grep -Fq "<string>$HOME_DIR</string>" "$1" 2>/dev/null || grep -Fq "<string>$HOME_DIR_AS_GIVEN</string>" "$1" 2>/dev/null ||
    { legacy_home_links_here && grep -Fq "<string>$LEGACY_HOME</string>" "$1" 2>/dev/null; }
}
if [ -n "${T3_BOOT_SERVICE_UNIT:-}" ] || [ -n "${T3_SERVICE_LAUNCHER_CONTEXT:-}" ] || [ -n "${MTALK_SERVICE_CONTEXT:-}" ]; then
  fail "Run the migration from Terminal.app, not from the app's background service."
fi
for label in "$OLD_SERVICE_LABEL" "$NEW_SERVICE_LABEL"; do
  SERVICE_PID=$(service_pid "$label")
  ancestor=${PPID:-}
  while [ -n "$SERVICE_PID" ] && [ -n "$ancestor" ] && [ "$ancestor" -gt 1 ] 2>/dev/null; do
    [ "$ancestor" != "$SERVICE_PID" ] || fail "Run the migration from Terminal.app, not from the app's background service."
    next=$(ps -o ppid= -p "$ancestor" 2>/dev/null | tr -d ' ' || true)
    [ "$next" != "$ancestor" ] || break
    ancestor=$next
  done
done
release_locks() {
  for lock in $LOCKS_HELD; do
    holder=$(cat "$lock/pid" 2>/dev/null || true)
    if [ -z "$holder" ] || [ "$holder" = "$$" ]; then
      rm -rf "$lock" 2>/dev/null || true
    fi
  done
  LOCKS_HELD=
}
acquire_lock() {
  lock=$1
  if ! mkdir "$lock" 2>/dev/null; then
    holder=$(cat "$lock/pid" 2>/dev/null || true)
    case "$holder" in
      ''|*[!0-9]*)
        if [ -n "$(find "$lock" -maxdepth 0 -mmin +1 2>/dev/null || true)" ]; then
          mtalk_log "Clearing stale updater lock ($lock)."
          rm -rf "$lock" 2>/dev/null || true
        else
          fail "Another updater is already running ($lock)."
        fi
        ;;
      *)
        if kill -0 "$holder" 2>/dev/null; then
          fail "Another updater is already running (pid $holder)."
        fi
        mtalk_log "Clearing stale updater lock from exited pid $holder."
        rm -rf "$lock" 2>/dev/null || true
        ;;
    esac
    mkdir "$lock" || fail "Could not acquire updater lock ($lock)."
  fi
  LOCKS_HELD="$LOCKS_HELD $lock"
  printf '%s\n' "$$" >"$lock/pid"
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
# Each launcher and launch agent, as "<name in the backup> <live path>".
backed_up_files() {
  printf '%s\n' "bin-mtalk $HOME_DIR/bin/mtalk" "bin-velo $HOME_DIR/bin/velo" \
    "old-service.plist $OLD_PLIST" "new-service.plist $NEW_PLIST"
}
restore_pointers() {
  RESTORE_FAILED=0
  restore_runtime || RESTORE_FAILED=1
  paths_match "$BACKUP_DIR/runtime" "$HOME_DIR/runtime" || RESTORE_FAILED=1
  while read -r name live; do
    restore_file "$BACKUP_DIR/$name" "$live" || RESTORE_FAILED=1
    paths_match "$BACKUP_DIR/$name" "$live" || RESTORE_FAILED=1
  done <<EOF_FILES
$(backed_up_files)
EOF_FILES
  [ "$RESTORE_FAILED" -eq 0 ]
}
backup_pointers() {
  mkdir -p "$BACKUP_DIR"
  if [ -d "$HOME_DIR/runtime" ]; then cp -R "$HOME_DIR/runtime" "$BACKUP_DIR/runtime"; fi
  while read -r name live; do
    if [ -e "$live" ]; then cp -p "$live" "$BACKUP_DIR/$name"; fi
  done <<EOF_FILES
$(backed_up_files)
EOF_FILES
}
gui_pid() {
  lsappinfo info -only pid -app "$1" 2>/dev/null |
    sed -n 's/.*pid[[:space:]]*=[[:space:]]*\([0-9][0-9]*\).*/\1/p' | head -n 1 || true
}
# launchd's label for an app it opened: application.<bundle id>.<app inode>.<executable inode>.
expected_labels() {
  app=$1
  app_ino=$(stat -f '%i' "$app" 2>/dev/null || stat -c '%i' "$app" 2>/dev/null || true)
  executable="$app/Contents/MacOS/$(basename "$app" .app)"
  [ -e "$executable" ] || return 0
  exec_ino=$(stat -f '%i' "$executable" 2>/dev/null || stat -c '%i' "$executable" 2>/dev/null || true)
  if [ -n "$app_ino" ] && [ -n "$exec_ino" ]; then
    printf 'application.%s.%s.%s\n' "$OLD_BUNDLE_ID" "$app_ino" "$exec_ino"
    printf 'application.%s.%s.%s\n' "$NEW_BUNDLE_ID" "$app_ino" "$exec_ino"
  fi
}
live_gui_pids() {
  {
    for id in "$OLD_BUNDLE_ID" "$NEW_BUNDLE_ID"; do
      pid=$(gui_pid "$id")
      if [ -n "$pid" ] && [ "$pid" != 0 ] && kill -0 "$pid" 2>/dev/null; then
        printf '%s\n' "$pid"
      fi
    done
    if command -v launchctl >/dev/null 2>&1; then
      for app in "$MTALK_APP" "$VELO_APP"; do
        [ -e "$app" ] || continue
        for label in $(expected_labels "$app"); do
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
quit_all_live() {
  live_pids=$(live_gui_pids)
  [ -n "$live_pids" ] || return 0
  GUI_WAS_RUNNING=1
  for id in "$OLD_BUNDLE_ID" "$NEW_BUNDLE_ID"; do
    # Only an app that is running: asking for one macOS cannot find can raise a dialog.
    [ -n "$(gui_pid "$id")" ] || continue
    run_with_timeout 10 osascript \
      -e 'ignoring application responses' \
      -e "tell application id \"$id\" to quit" \
      -e 'end ignoring' </dev/null >/dev/null 2>&1 || true
  done
  deadline=$(( $(date +%s) + QUIT_WAIT_SECONDS ))
  term_sent=0
  while [ "$(date +%s)" -lt "$deadline" ]; do
    remaining=$(live_gui_pids)
    [ -n "$remaining" ] || return 0
    if [ "$term_sent" -eq 0 ] && [ "$(date +%s)" -ge $((deadline - QUIT_WAIT_SECONDS + 5)) ]; then
      for pid in $remaining; do kill -TERM "$pid" 2>/dev/null || true; done
      term_sent=1
    fi
    sleep 1
  done
  remaining=$(live_gui_pids)
  if [ -n "$remaining" ]; then
    mtalk_log "The app is still running (pid $remaining); sending SIGKILL."
    for pid in $remaining; do kill -KILL "$pid" 2>/dev/null || true; done
    kill_deadline=$(( $(date +%s) + 5 ))
    while [ "$(date +%s)" -lt "$kill_deadline" ] && [ -n "$(live_gui_pids)" ]; do sleep 1; done
  fi
  remaining=$(live_gui_pids)
  [ -z "$remaining" ] || { mtalk_err "The app is still running (pid $remaining); refusing to switch bundles."; return 1; }
}
# Unload a launch agent and wait until launchd has let go of it.
stop_service() {
  label=$1
  service_loaded "$label" || return 0
  SERVICES_STOPPED="$SERVICES_STOPPED $label"
  launchctl bootout "$SERVICE_PREFIX/$label" >/dev/null 2>&1 || true
  deadline=$(( $(date +%s) + STOP_WAIT_SECONDS ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    service_loaded "$label" || return 0
    sleep 1
  done
  mtalk_err "The background service ($label) did not stop."
  return 1
}
restart_stopped_services() {
  for label in $SERVICES_STOPPED; do
    plist="$AGENTS_DIR/$label.plist"
    if [ -f "$plist" ]; then
      launchctl bootstrap "$SERVICE_PREFIX" "$plist" >/dev/null 2>&1 || mtalk_err "Could not restart $label; log out and back in to start it."
    fi
  done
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
  ELECTRON_RUN_AS_NODE=1 "$VELO_EXEC" -e 'const fs=require("fs"); const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(String(d[process.argv[2]] ?? ""));' "$runtime_file" "$key" </dev/null 2>/dev/null || true
}
# The server records itself here while it owns the data folder.
home_owner_pid() {
  runtime_file="$HOME_DIR/userdata/server-runtime.json"
  [ -f "$runtime_file" ] || return 0
  owner=$(runtime_field pid "$runtime_file")
  case "$owner" in
    ''|*[!0-9]*) return 0 ;;
  esac
  if kill -0 "$owner" 2>/dev/null; then printf '%s\n' "$owner"; fi
}
# A starting server takes this lock before it writes server-runtime.json, and holds it while it runs.
# Probe it as the server does (isServerOwnershipHeld): the owner's exclusive lock turns a read-only
# open away. A lock that cannot be read counts as held, so the folder is never moved under a server.
home_owner_locked() {
  owner_lock="$HOME_DIR/userdata/server-owner.sqlite"
  [ -f "$owner_lock" ] || return 1
  ! sqlite3 -readonly "$owner_lock" 'SELECT 1 FROM sqlite_master;' </dev/null >/dev/null 2>&1
}
home_in_use() { [ -n "$(home_owner_pid)" ] || home_owner_locked; }
wait_for_quiet_home() {
  deadline=$(( $(date +%s) + QUIT_WAIT_SECONDS ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    home_in_use || return 0
    sleep 1
  done
  ! home_in_use
}
# Piped from curl, the shell reads this script from stdin, so no child may read it too.
run_version_check() { run_with_timeout 30 "$1" --version </dev/null >/dev/null 2>&1; }
verify_velo() {
  [ -d "$1" ] || return 1
  [ "$(bundle_id "$1")" = "$NEW_BUNDLE_ID" ] || return 1
  [ -x "$1/Contents/MacOS/Velo" ] || return 1
  run_version_check "$1/Contents/MacOS/Velo"
}
velo_migration_head() {
  head=$(ELECTRON_RUN_AS_NODE=1 "$1" "$2" __adopt-app --base-dir "$HOME_DIR" --print-migration-level </dev/null 2>/dev/null | tr -d '[:space:]' || true)
  case "$head" in
    ''|*[!0-9]*) return 1 ;;
    *) printf '%s\n' "$head" ;;
  esac
}
# Velo refuses a database newer than it knows. An older one it upgrades on first start, after which
# the old app can no longer open it, so that case is noted and the database is copied first.
check_database_gate() {
  database="$HOME_DIR/userdata/statev2.sqlite"
  DATABASE_UPGRADE=0
  [ -f "$database" ] || fail "Could not find the database at $database. Open the app once, then re-run."
  db_head=$(sqlite3 -readonly "$database" 'SELECT COALESCE(MAX(migration_id), 0) FROM effect_sql_migrations;' </dev/null 2>/dev/null | tr -d '[:space:]' || true)
  case "$db_head" in
    ''|*[!0-9]*) fail "Could not read the database migration level at $database." ;;
  esac
  if [ "$db_head" -gt "$VELO_MIGRATION_HEAD" ]; then
    fail "The database has migration $db_head, but this Velo release only knows through $VELO_MIGRATION_HEAD. Install a newer Velo release, then re-run."
  fi
  if [ "$db_head" -lt "$VELO_MIGRATION_HEAD" ]; then DATABASE_UPGRADE=1; fi
}
snapshot_database() {
  mkdir -p "$BACKUP_DIR/database" || return 1
  for file in "$HOME_DIR"/userdata/statev2.sqlite "$HOME_DIR"/userdata/statev2.sqlite-wal "$HOME_DIR"/userdata/statev2.sqlite-shm; do
    [ -e "$file" ] || continue
    # APFS clones the file without copying it; any other volume gets a plain copy.
    cp -c "$file" "$BACKUP_DIR/database/" 2>/dev/null || cp -p "$file" "$BACKUP_DIR/database/" || return 1
  done
}
retained_app() {
  if [ -e "$BACKUP_DIR/mTalk.app" ]; then printf '%s\n' "$BACKUP_DIR/mTalk.app"; return 0; fi
  if [ -e "$BACKUP_DIR/Velo.app" ]; then printf '%s\n' "$BACKUP_DIR/Velo.app"; return 0; fi
  if [ -e "$MTALK_APP" ]; then printf '%s\n' "$MTALK_APP"; fi
}
recovery_hint() {
  mtalk_err "${1:-Velo is not ready.} The old app and Velo's launchers were left in place; re-run the migration command. Log: ${ADOPT_LOG:-none}."
}
recovery_notes() {
  old_app=$(retained_app)
  [ -n "$old_app" ] || return 0
  old_exec="$old_app/Contents/MacOS/$(basename "$old_app" .app)"
  mtalk_log "The old app is kept at $old_app, with the launchers and launch agent it used in $BACKUP_DIR."
  if [ "$DATABASE_UPGRADE" -eq 1 ]; then
    mtalk_log "Velo upgrades the database on first start, and the old app cannot open it afterwards. A copy from before the upgrade is in $BACKUP_DIR/database."
  fi
  mtalk_log "To go back: quit Velo; run: launchctl bootout $SERVICE_PREFIX/$NEW_SERVICE_LABEL; delete $NEW_PLIST; move $VELO_APP aside and $old_app back into $APPS_DIR; open the old app."
  mtalk_log "If you used the background service, also run: ELECTRON_RUN_AS_NODE=1 \"$old_exec\" \"$old_app/Contents/Resources/app.asar/apps/server/dist/bin.mjs\" service install"
  if [ -n "$HOME_MOVED_FROM" ]; then
    mtalk_log "The data folder was renamed. To undo that first: remove the $HOME_MOVED_FROM link, then move $HOME_DIR back to $HOME_MOVED_FROM."
  fi
}
acquire_lock "$APPS_DIR/.velo-app-swap.lock"
# Builds from before the rename take this lock for their own updates.
acquire_lock "$APPS_DIR/.mtalk-app-swap.lock"
sweep_stale_stages
undo_home_move() {
  [ -n "$HOME_MOVED_FROM" ] || return 0
  if [ -L "$HOME_MOVED_FROM" ]; then rm -f "$HOME_MOVED_FROM" || return 1; fi
  [ ! -e "$HOME_MOVED_FROM" ] || return 1
  mv "$HOME_DIR" "$HOME_MOVED_FROM" || return 1
  HOME_DIR=$HOME_MOVED_FROM
  HOME_MOVED_FROM=
  set_home_paths
  rm -f "$HOME_DIR/$HOME_MOVE_MARKER"
}
on_exit() {
  status=$?
  trap '' INT TERM HUP
  trap - EXIT
  if [ "$status" -ne 0 ] && [ "$ROLLBACK_NEEDED" -eq 1 ]; then
    mtalk_err "Migration failed before Velo started. Restoring the previous install."
    RESTORE_FAILED=0
    if [ "$POINTERS_CHANGED" -eq 1 ]; then restore_pointers || RESTORE_FAILED=1; fi
    if [ "$RESTORE_FAILED" -eq 0 ]; then undo_home_move || RESTORE_FAILED=1; fi
    if [ "$RESTORE_FAILED" -eq 0 ]; then
      if [ "$VELO_INSTALLED" -eq 1 ] && [ -e "$VELO_APP" ]; then
        rm -rf "$VELO_APP" 2>/dev/null || RESTORE_FAILED=1
      fi
      if [ -n "$OLD_VELO_MOVED" ] && [ -e "$OLD_VELO_MOVED" ] && [ ! -e "$VELO_APP" ]; then
        mv "$OLD_VELO_MOVED" "$VELO_APP" || RESTORE_FAILED=1
      fi
    fi
    if [ "$RESTORE_FAILED" -eq 0 ]; then
      restart_stopped_services
      if [ "$GUI_WAS_RUNNING" -eq 1 ]; then
        for app in "$MTALK_APP" "$VELO_APP"; do
          if [ -e "$app" ]; then open "$app" >/dev/null 2>&1 || true; break; fi
        done
      fi
      mtalk_err "The previous install is back as it was."
    else
      mtalk_err "Could not restore everything. Nothing was deleted: the launchers and launch agent from before are in ${BACKUP_DIR:-stage/retired.noindex in the data folder}. Restore them by hand before starting the app."
    fi
  fi
  if [ -n "$STAGE_DIR" ]; then rm -rf "$STAGE_DIR" 2>/dev/null || true; fi
  if [ -n "$STAGING_APP" ]; then rm -rf "$STAGING_APP" 2>/dev/null || true; fi
  release_locks
  exit "$status"
}
trap on_exit EXIT
trap 'exit 130' INT TERM HUP

# --- 1. What is installed ---
if [ -f "$CURRENT_HOME/$HOME_MOVE_MARKER" ]; then
  if [ ! -e "$LEGACY_HOME" ] && [ ! -L "$LEGACY_HOME" ]; then
    mtalk_log "Linking $LEGACY_HOME to $CURRENT_HOME, which an interrupted --move-home run left out."
    ln -s "$(basename "$CURRENT_HOME")" "$LEGACY_HOME" || fail "Could not link $LEGACY_HOME to $CURRENT_HOME."
  fi
  rm -f "$CURRENT_HOME/$HOME_MOVE_MARKER"
fi
pointers_recognised || fail "A launcher in $HOME_DIR names an app this script does not manage. Refusing to migrate."
VELO_ID=
if [ -e "$VELO_APP" ]; then VELO_ID=$(bundle_id "$VELO_APP"); fi
case "$VELO_ID" in
  ''|"$OLD_BUNDLE_ID"|"$NEW_BUNDLE_ID") ;;
  *) fail "Unexpected bundle identifier for $VELO_APP" ;;
esac
if [ -e "$MTALK_APP" ] && [ "$(bundle_id "$MTALK_APP")" != "$OLD_BUNDLE_ID" ]; then
  fail "Unexpected bundle identifier for $MTALK_APP"
fi
if [ -f "$OLD_PLIST" ] && ! plist_serves_home "$OLD_PLIST"; then
  fail "The background service serves another data folder, not $HOME_DIR. Pass --home for the folder it serves."
fi
WANT_HOME_MOVE=0
if [ "$MOVE_HOME" -eq 1 ] && [ "$HOME_DIR" = "$LEGACY_HOME" ]; then
  [ ! -e "$CURRENT_HOME" ] || fail "$CURRENT_HOME already exists, so $LEGACY_HOME cannot be renamed to it."
  WANT_HOME_MOVE=1
fi
if [ ! -e "$MTALK_APP" ] && [ "$VELO_ID" = "$NEW_BUNDLE_ID" ] && [ ! -e "$OLD_PLIST" ] && [ -e "$HOME_DIR/bin/velo" ] && [ "$WANT_HOME_MOVE" -eq 0 ] && verify_velo "$VELO_APP"; then
  mtalk_log "already migrated: Velo is installed and its launchers and launch agent use the new names."
  exit 0
fi
if [ ! -e "$MTALK_APP" ] && [ -z "$VELO_ID" ]; then
  fail "Neither $MTALK_APP nor $VELO_APP is installed. Install Velo instead: curl -fsSL https://raw.githubusercontent.com/$REPO/main/scripts/mtalk/install-mac-release.sh | sh"
fi

# --- 2. The new bundle, verified before anything is touched ---
VELO_NEEDS_INSTALL=1
if [ "$VELO_ID" = "$NEW_BUNDLE_ID" ]; then
  if verify_velo "$VELO_APP"; then
    VELO_NEEDS_INSTALL=0
  else
    mtalk_log "The installed Velo.app failed validation. Downloading a fresh bundle."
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
  RELEASE_BASE=$(env_value RELEASE_BASE_URL)
  case "$RELEASE" in
    http://*|https://*|file://*) RELEASE_BASE=$RELEASE ;;
    *) RELEASE_BASE=${RELEASE_BASE:-https://github.com/$REPO/releases/download/$RELEASE} ;;
  esac
  ARCHIVE="Velo-macos-$ARCH.tar.gz"
  STAGE_DIR=$(mktemp -d "${TMPDIR:-/tmp}/velo-migrate.XXXXXX") || fail "Could not create a migration stage."
  mtalk_log "Downloading $ARCHIVE from $RELEASE..."
  curl -fsSL "$RELEASE_BASE/$ARCHIVE" -o "$STAGE_DIR/$ARCHIVE" 2>/dev/null || fail "Could not download $ARCHIVE. A release from before the bundle identifier changed does not have it."
  curl -fsSL "$RELEASE_BASE/SHA256SUMS" -o "$STAGE_DIR/SHA256SUMS" 2>/dev/null || fail "Could not download SHA256SUMS."
  expected=$(grep -E "[[:space:]]$ARCHIVE$" "$STAGE_DIR/SHA256SUMS" | awk '{print $1}' | head -n 1 || true)
  [ -n "$expected" ] || fail "SHA256SUMS did not list $ARCHIVE."
  actual=$(shasum -a 256 "$STAGE_DIR/$ARCHIVE" | awk '{print $1}')
  [ "$expected" = "$actual" ] || fail "Checksum verification failed for $ARCHIVE."
  tar -xzf "$STAGE_DIR/$ARCHIVE" -C "$STAGE_DIR" 2>/dev/null || fail "Could not extract $ARCHIVE."
  [ -d "$STAGE_DIR/Velo.app" ] || fail "Missing app bundle in $ARCHIVE."
  [ "$(bundle_id "$STAGE_DIR/Velo.app")" = "$NEW_BUNDLE_ID" ] || fail "Unexpected bundle identifier in $ARCHIVE; it must be $NEW_BUNDLE_ID."
  codesign --verify --deep --strict "$STAGE_DIR/Velo.app" >/dev/null 2>&1 || fail "Code-signature verification failed for Velo.app."
  # Stage beside the destination now, so the switch later is two renames.
  STAGING_APP="$APPS_DIR/.velo-staging-$$"
  rm -rf "$STAGING_APP" 2>/dev/null || true
  ditto "$STAGE_DIR/Velo.app" "$STAGING_APP" >/dev/null 2>&1 || fail "Could not stage Velo.app."
  xattr -cr "$STAGING_APP" >/dev/null 2>&1 || fail "Could not clear Velo.app quarantine attributes."
  rm -rf "$STAGE_DIR" 2>/dev/null || true
  STAGE_DIR=
  VELO_SOURCE=$STAGING_APP
else
  VELO_SOURCE=$VELO_APP
fi
VELO_EXEC="$VELO_SOURCE/Contents/MacOS/Velo"
VELO_ENTRY="$VELO_SOURCE/Contents/Resources/app.asar/apps/server/dist/bin.mjs"
[ "$(bundle_id "$VELO_SOURCE")" = "$NEW_BUNDLE_ID" ] && [ -x "$VELO_EXEC" ] && run_version_check "$VELO_EXEC" ||
  fail "Velo.app failed validation before the database safety gate."
VELO_MIGRATION_HEAD=$(velo_migration_head "$VELO_EXEC" "$VELO_ENTRY") || fail "Could not read Velo's migration level from the bundle."
check_database_gate
TIMESTAMP=$(date '+%Y%m%d-%H%M%S')
set_home_paths
mkdir -p "$HOME_DIR/stage" "$BACKUP_DIR"
backup_pointers

# --- 3. Stop the app and its service; from here a failure restores the old install ---
SERVICE_INSTALLED=0
if [ -f "$OLD_PLIST" ] || [ -f "$NEW_PLIST" ]; then SERVICE_INSTALLED=1; fi
ROLLBACK_NEEDED=1
quit_all_live || fail "Could not quit the app before switching."
stop_service "$OLD_SERVICE_LABEL" || fail "Could not stop the old background service."
stop_service "$NEW_SERVICE_LABEL" || fail "Could not stop the background service."
if ! wait_for_quiet_home; then
  owner=$(home_owner_pid)
  [ -z "$owner" ] || fail "Another server (pid $owner) is still using $HOME_DIR. Stop it, then re-run."
  fail "Another server is still starting or using $HOME_DIR (server-owner.sqlite is locked). Stop it, then re-run."
fi
if [ "$DATABASE_UPGRADE" -eq 1 ]; then
  snapshot_database || fail "Could not copy the database before the upgrade."
fi

# --- 4. Switch the bundle, launch agent and launchers while nothing runs ---
if [ "$VELO_NEEDS_INSTALL" -eq 1 ]; then
  if [ -e "$VELO_APP" ]; then
    OLD_VELO_MOVED="$BACKUP_DIR/Velo.app"
    mv "$VELO_APP" "$OLD_VELO_MOVED" || fail "Could not move the previous Velo.app aside."
  fi
  mv "$STAGING_APP" "$VELO_APP" 2>/dev/null || fail "Could not install Velo.app."
  STAGING_APP=
  VELO_INSTALLED=1
  VELO_EXEC="$VELO_APP/Contents/MacOS/Velo"
  VELO_ENTRY="$VELO_APP/Contents/Resources/app.asar/apps/server/dist/bin.mjs"
fi
POINTERS_CHANGED=1
if [ "$WANT_HOME_MOVE" -eq 1 ]; then
  mtalk_log "Renaming $LEGACY_HOME to $CURRENT_HOME and leaving a link at the old path."
  : >"$LEGACY_HOME/$HOME_MOVE_MARKER" || fail "Could not prepare $LEGACY_HOME for the rename."
  if ! mv "$LEGACY_HOME" "$CURRENT_HOME"; then
    rm -f "$LEGACY_HOME/$HOME_MOVE_MARKER"
    fail "Could not rename the data folder."
  fi
  HOME_MOVED_FROM=$LEGACY_HOME
  HOME_DIR=$CURRENT_HOME
  set_home_paths
  # Worktrees, Git and scripts recorded the old path; the link keeps every one of them valid.
  ln -s "$(basename "$CURRENT_HOME")" "$LEGACY_HOME" || fail "Could not link $LEGACY_HOME to $CURRENT_HOME."
  rm -f "$CURRENT_HOME/$HOME_MOVE_MARKER"
fi
if [ -f "$OLD_PLIST" ]; then
  # Velo's installer rewrites the launch agent it finds under its own label, so hand it the old
  # one there, already naming the folder it will serve.
  PLIST_HOME=$HOME_DIR
  if legacy_home_links_here; then PLIST_HOME=$LEGACY_HOME; fi
  sed -e "s#$OLD_SERVICE_LABEL#$NEW_SERVICE_LABEL#g" -e "s#<string>$PLIST_HOME#<string>$HOME_DIR#g" "$OLD_PLIST" >"$NEW_PLIST" || fail "Could not write $NEW_PLIST."
  rm -f "$OLD_PLIST" || fail "Could not remove $OLD_PLIST."
fi
: >>"$ADOPT_LOG" 2>/dev/null || true
if ! ELECTRON_RUN_AS_NODE=1 "$VELO_EXEC" "$VELO_ENTRY" __adopt-app --base-dir "$HOME_DIR" </dev/null >>"$ADOPT_LOG" 2>&1; then
  fail "Velo could not take over $HOME_DIR. See $ADOPT_LOG."
fi

# --- 5. Start Velo. It may upgrade the database, so nothing is rolled back from here ---
ROLLBACK_NEEDED=0
if [ "$SERVICE_INSTALLED" -eq 1 ]; then
  [ -f "$NEW_PLIST" ] || { recovery_hint "Velo did not write its launch agent."; fail "Missing $NEW_PLIST."; }
  launchctl enable "$SERVICE_PREFIX/$NEW_SERVICE_LABEL" >/dev/null 2>&1 || true
  if ! launchctl bootstrap "$SERVICE_PREFIX" "$NEW_PLIST" >/dev/null 2>&1; then
    recovery_hint "Could not start the Velo service."
    fail "Could not start the Velo service."
  fi
  deadline=$(( $(date +%s) + WAIT_SECONDS ))
  ready=0
  while [ "$(date +%s)" -lt "$deadline" ]; do
    LAUNCHD_PID=$(service_pid "$NEW_SERVICE_LABEL")
    if [ -n "$LAUNCHD_PID" ] && [ -f "$HOME_DIR/userdata/server-runtime.json" ]; then
      RUNTIME_FILE="$HOME_DIR/userdata/server-runtime.json"
      OWNER_PID=$(runtime_field pid "$RUNTIME_FILE")
      ORIGIN=$(runtime_field origin "$RUNTIME_FILE")
      SERVICE_MANAGED=$(runtime_field serviceManaged "$RUNTIME_FILE")
      OWNER_PPID=$(ps -o ppid= -p "$OWNER_PID" 2>/dev/null | tr -d ' ' || true)
      case "$ORIGIN" in
        http://127.0.0.1:*|http://localhost:*|http://\[::1\]:*) LOCAL_ORIGIN=1 ;;
        *) LOCAL_ORIGIN=0 ;;
      esac
      # launchd runs the launcher, which starts the server as its child.
      if [ "$SERVICE_MANAGED" = true ] && [ "$LOCAL_ORIGIN" -eq 1 ] && [ -n "$OWNER_PID" ] && kill -0 "$OWNER_PID" 2>/dev/null && [ "$OWNER_PPID" = "$LAUNCHD_PID" ]; then
        if curl -fsS --max-time 2 "${ORIGIN%/}/.well-known/oauth-authorization-server" >/dev/null 2>&1; then
          ready=1
          break
        fi
      fi
    fi
    sleep 1
  done
  if [ "$ready" -ne 1 ]; then
    recovery_hint "Velo did not become ready."
    fail "The Velo service did not become ready after launchd started it."
  fi
fi

# --- 6. Retire the old app and register the new one ---
if [ -e "$MTALK_APP" ]; then
  if ! mv "$MTALK_APP" "$BACKUP_DIR/mTalk.app"; then
    recovery_hint "Velo is installed, but mTalk.app could not be moved aside."
    fail "Could not retire mTalk.app after Velo became ready."
  fi
fi
for retired in "$BACKUP_DIR/mTalk.app" "$BACKUP_DIR/Velo.app"; do
  if [ -e "$retired" ]; then "$LSREGISTER" -u "$retired" >/dev/null 2>&1 || true; fi
done
# Claims velo:// and mtalk:// links for the new bundle.
"$LSREGISTER" -f "$VELO_APP" >/dev/null 2>&1 || true
open "$VELO_APP" >/dev/null 2>&1 || true
mtalk_log "Migration complete. Velo is at $VELO_APP and uses $HOME_DIR."
mtalk_log "macOS treats Velo as a new app. If it asks to use \"mtalk Safe Storage\" from your keychain, enter your login password and choose Always Allow: that key unlocks your saved secrets."
mtalk_log "Grant Velo again in System Settings > Privacy & Security whatever you had granted before: Screen & System Audio Recording, Accessibility, Microphone and Full Disk Access. Local Network, Automation and folder access ask again on first use."
if [ "$(env_value MIGRATE_OPEN_SETTINGS)" != 0 ]; then
  open "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture" >/dev/null 2>&1 || true
fi
recovery_notes
