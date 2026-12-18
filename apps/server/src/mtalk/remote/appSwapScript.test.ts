// oxlint-disable-next-line effecttsgo/node-builtin-import -- Runs the app swap shell script against a temp folder.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Builds the temp folder and stub commands.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Temp folder paths.
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { POSIX_CONFIGURED_HOME } from "@t3tools/shared/productHome";

import { APP_SWAP_SCRIPT, renderAppSwapHelper } from "./MtalkUpdateService.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../../../..");

// Stand-ins for the macOS commands the swap calls; each logs its call.
const STUBS: Record<string, string> = {
  sleep: `[ "$STUB_FAST_SLEEP" = 1 ] && exit 0; exec /bin/sleep "$@"`,
  lsappinfo: `if [ "$STUB_DESKTOP" != 1 ]; then exit 0; fi
case "$*" in
  *com.apple.dock*) echo ' pid = 652 !cgsConnection' ;;
  *com.markwai.velo*)
    if [ -f "$STUB_NEW_PID_FILE" ]; then
      new_pid="$(cat "$STUB_NEW_PID_FILE")"
      if [ -n "$new_pid" ] && kill -0 "$new_pid" 2>/dev/null; then
        echo ' pid = '"$new_pid"' !cgsConnection'
        exit 0
      fi
    fi
    if [ -f "$STUB_REAPPEAR_PID_FILE" ]; then
      re_pid="$(cat "$STUB_REAPPEAR_PID_FILE")"
      if [ -n "$re_pid" ] && kill -0 "$re_pid" 2>/dev/null; then
        echo ' pid = '"$re_pid"' !cgsConnection'
        exit 0
      fi
    fi
    if [ -n "$STUB_GUI_PID" ]; then
      if kill -0 "$STUB_GUI_PID" 2>/dev/null; then
        echo ' pid = '"$STUB_GUI_PID"' !cgsConnection'
      elif [ -f "$STUB_LS_LAG_FILE" ]; then
        rem="$(cat "$STUB_LS_LAG_FILE")"
        if [ "$rem" -gt 0 ]; then
          next=$((rem - 1))
          echo "$next" >"$STUB_LS_LAG_FILE"
          echo ' pid = '"$STUB_GUI_PID"' !cgsConnection'
          if [ "$next" -eq 0 ]; then echo ls-cleared >>"$STUB_LOG"; fi
        fi
      fi
    fi
    ;;
esac
exit 0`,
  osascript: `echo osascript >>"$STUB_LOG"
if [ "$STUB_SEND_HUP" = 1 ]; then
  kill -HUP "$PPID" 2>/dev/null || true
fi
if [ "$STUB_IGNORE_QUIT" != 1 ]; then
  if [ -n "$STUB_GUI_PID" ] && kill -0 "$STUB_GUI_PID" 2>/dev/null; then
    kill "$STUB_GUI_PID" 2>/dev/null || true
    if [ "$STUB_DOCK_CLICK_ON_QUIT" = 1 ] && [ ! -f "$STUB_REAPPEAR_PID_FILE" ]; then
      /bin/sleep 60 >/dev/null 2>&1 &
      echo $! >"$STUB_REAPPEAR_PID_FILE"
      echo dock-reopened >>"$STUB_LOG"
    fi
  elif [ -f "$STUB_REAPPEAR_PID_FILE" ]; then
    re_pid="$(cat "$STUB_REAPPEAR_PID_FILE")"
    if [ -n "$re_pid" ] && kill -0 "$re_pid" 2>/dev/null; then
      kill "$re_pid" 2>/dev/null || true
    fi
  fi
fi
exit 0`,
  launchctl: `if [ "$1" = list ]; then
  if [ "\${STUB_DROP_LABEL_AFTER_VERIFY:-0}" = 1 ] && [ -f "$STUB_NEW_PID_FILE" ]; then
    if [ -f "$STUB_DROP_SEEN_FILE" ]; then
      exit 0
    fi
    echo 1 >"$STUB_DROP_SEEN_FILE"
  fi
  if [ -f "$STUB_LAUNCHCTL_LIST_FILE" ]; then
    while read -r pid status label; do
      if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
        printf '%s\t%s\t%s\n' "$pid" "$status" "$label"
      fi
    done <"$STUB_LAUNCHCTL_LIST_FILE"
  fi
  exit 0
fi
echo "launchctl $1" >>"$STUB_LOG"
if [ "$1" = print ] && [ -n "$STUB_SERVICE_LABEL" ]; then [ "\${2##*/}" = "$STUB_SERVICE_LABEL" ]; exit; fi
[ "$1" = print ] && exit "$STUB_SERVICE_PRINT"
if [ "$1" = kickstart ] && [ -n "$STUB_SERVICE_LABEL" ]; then echo "kickstart \${3##*/}" >>"$STUB_LOG"; fi
exit 0`,
  lsregister: `echo "lsregister $1" >>"$STUB_LOG"
for candidate in "$(dirname "$2")"/.velo-update.*/*.app; do
  if [ -e "$candidate" ]; then echo "transient-app-bundle" >>"$STUB_LOG"; fi
done
if [ -n "$STUB_TMP_DIR" ] && [ -e "$STUB_TMP_DIR" ]; then echo "tmp-still-present" >>"$STUB_LOG"; fi
exit 0`,
  open: `if [ "$1" = "-a" ] || [ "$2" = "-a" ]; then echo "open -a" >>"$STUB_LOG"; elif [ "$1" = "-n" ]; then echo "open -n" >>"$STUB_LOG"; else echo open >>"$STUB_LOG"; fi
target="$1"
[ "$1" = "-n" ] && target="$2"
count=0
if [ -f "$STUB_OPEN_COUNT_FILE" ]; then count="$(cat "$STUB_OPEN_COUNT_FILE")"; fi
count=$((count + 1))
echo "$count" >"$STUB_OPEN_COUNT_FILE"
if [ "$count" -gt "$STUB_OPEN_NOOP_COUNT" ]; then
  /bin/sleep 60 >/dev/null 2>&1 &
  launched=$!
  echo "$launched" >"$STUB_NEW_PID_FILE"
  if [ "$STUB_STALE_OPEN_ONCE" = 1 ] && [ "$count" -eq 1 ]; then
    printf '%s\t0\tapplication.com.markwai.velo.1.2\n' "$launched" >>"$STUB_LAUNCHCTL_LIST_FILE"
  elif [ "$STUB_OMIT_LAUNCHCTL_ON_OPEN" = 1 ]; then
    :
  elif [ -f "$target/Contents/MacOS/Velo" ]; then
    if [ "$(uname -s)" = Darwin ]; then
      app_ino="$(stat -f '%i' "$target")"
      exec_ino="$(stat -f '%i' "$target/Contents/MacOS/Velo")"
    else
      app_ino="$(stat -c '%i' "$target")"
      exec_ino="$(stat -c '%i' "$target/Contents/MacOS/Velo")"
    fi
    if [ "$1" = "-n" ]; then
      # macOS LaunchServices appends a .<UUID> instance suffix when launching via open -n.
      printf '%s\t0\tapplication.com.markwai.velo.%s.%s.DAC15EEA-75E2-4F52-968E-090A4908C103\n' "$launched" "$app_ino" "$exec_ino" >>"$STUB_LAUNCHCTL_LIST_FILE"
    else
      printf '%s\t0\tapplication.com.markwai.velo.%s.%s\n' "$launched" "$app_ino" "$exec_ino" >>"$STUB_LAUNCHCTL_LIST_FILE"
    fi
  fi
fi
exit 0`,
  xattr: "exit 0",
  ditto: `case "$2" in */.velo-update.*/*.app) echo "transient-app-bundle" >>"$STUB_LOG" ;; esac
[ "\${STUB_SLOW_DITTO:-0}" = 1 ] && /bin/sleep 0.6
cp -R "$1" "$2"`,
  // Fails moving the new bundle into place, and optionally fails the rollback too.
  mv: `case "$1" in */.velo-update.*/*.app) echo "transient-app-bundle" >>"$STUB_LOG" ;; esac
case "$2" in */.velo-update.*/*.app) echo "transient-app-bundle" >>"$STUB_LOG" ;; esac
case "$1" in */.velo-update.*/staged)
  [ "$STUB_FAIL_INSTALL" = 1 ] && exit 1
  if [ "$STUB_SPAWN_STALE_ON_INSTALL" = 1 ]; then
    /bin/sleep 60 >/dev/null 2>&1 &
    stale_pid=$!
    echo "$stale_pid" >"$STUB_STALE_PID_FILE"
    printf '%s\t0\tapplication.com.markwai.velo.1.2\n' "$stale_pid" >>"$STUB_LAUNCHCTL_LIST_FILE"
    echo stale-spawned-on-install >>"$STUB_LOG"
  fi
  ;;
esac
case "$1" in */.velo-update.*/previous) [ "$STUB_FAIL_ROLLBACK" = 1 ] && exit 1 ;; esac
exec /bin/mv "$@"`,
};

function spawnOrphanSleep(ignoreTerm = false): string {
  const cmd = ignoreTerm
    ? "trap '' TERM; /bin/sleep 60 >/dev/null 2>&1 & echo $!"
    : "/bin/sleep 60 >/dev/null 2>&1 & echo $!";
  return NodeChildProcess.execFileSync("/bin/sh", ["-c", cmd], { encoding: "utf8" }).trim();
}

function runSwap(options: {
  readonly running: boolean;
  readonly reopen: "always" | "if-running" | "never";
  readonly desktop?: boolean;
  readonly allowNoDesktopSession?: boolean;
  readonly failInstall?: boolean;
  readonly failRollback?: boolean;
  readonly ignoreQuit?: boolean;
  readonly lsLagPolls?: number;
  readonly openNoopCount?: number;
  readonly dockClickOnQuit?: boolean;
  readonly sendHupOnQuit?: boolean;
  readonly withExecutable?: boolean;
  readonly omitExecutable?: boolean;
  readonly stalePostSwapInstance?: boolean;
  readonly immortalStalePostSwapInstance?: boolean;
  readonly staleOpenOnce?: boolean;
  readonly immortalStaleOnReopen?: boolean;
  readonly omitLaunchctlOnOpen?: boolean;
  readonly dropLabelAfterVerify?: boolean;
  readonly runningDevBuild?: boolean;
  readonly existingLockHolder?: "live" | "dead";
  /** The only launchd label `print` finds; unset, every label answers `STUB_SERVICE_PRINT`. */
  readonly serviceLabel?: string;
}) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-swap-test-"));
  const newPidFile = NodePath.join(root, "new-gui.pid");
  const reappearPidFile = NodePath.join(root, "reappear-gui.pid");
  const stalePidFile = NodePath.join(root, "stale-gui.pid");
  const launchctlListFile = NodePath.join(root, "launchctl-list.txt");
  const dropSeenFile = NodePath.join(root, "drop-seen");
  const openCountFile = NodePath.join(root, "open-count");
  const lsLagFile = NodePath.join(root, "ls-lag");
  const extraPids: Array<string> = [];
  let guiPid = "";
  try {
    const bin = NodePath.join(root, "bin");
    NodeFS.mkdirSync(bin);
    for (const [name, body] of Object.entries(STUBS)) {
      NodeFS.writeFileSync(NodePath.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
    const appPath = NodePath.join(root, "Applications", "Velo.app");
    NodeFS.mkdirSync(appPath, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(appPath, "version"), "old");
    const sourceApp = NodePath.join(root, "download", "Velo.app");
    NodeFS.mkdirSync(sourceApp, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(sourceApp, "version"), "new");
    if (!options.omitExecutable) {
      for (const dir of [appPath, sourceApp]) {
        NodeFS.mkdirSync(NodePath.join(dir, "Contents", "MacOS"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(dir, "Contents", "MacOS", "Velo"), "bin", {
          mode: 0o755,
        });
      }
    }
    NodeFS.writeFileSync(launchctlListFile, "");
    let devBuildPid = "";
    if (options.runningDevBuild) {
      devBuildPid = spawnOrphanSleep(false);
      extraPids.push(devBuildPid);
      NodeFS.appendFileSync(
        launchctlListFile,
        `${devBuildPid}\t0\tapplication.com.markwai.velo.dev.worktree.123.456\n`,
      );
    }
    if (options.existingLockHolder) {
      const lockDir = NodePath.join(NodePath.dirname(appPath), ".velo-app-swap.lock");
      NodeFS.mkdirSync(lockDir, { recursive: true });
      if (options.existingLockHolder === "live") {
        const holderPid = spawnOrphanSleep(false);
        extraPids.push(holderPid);
        NodeFS.writeFileSync(NodePath.join(lockDir, "pid"), `${holderPid}\n`);
      } else {
        NodeFS.writeFileSync(NodePath.join(lockDir, "pid"), "999999\n");
      }
    }
    // Orphaned, so the shell reaps it once killed and `kill -0` sees it gone.
    guiPid = options.running ? spawnOrphanSleep(Boolean(options.ignoreQuit)) : "";
    if (options.lsLagPolls) NodeFS.writeFileSync(lsLagFile, String(options.lsLagPolls));
    const log = NodePath.join(root, "calls.log");
    NodeFS.writeFileSync(log, "");
    // An exported variable of the same name must never pick what the swap replaces or deletes.
    const victim = NodePath.join(root, "project");
    NodeFS.mkdirSync(victim);
    NodeFS.writeFileSync(NodePath.join(victim, "README"), "keep");
    const updateTmpDir = NodePath.join(root, "update-tmp");
    NodeFS.mkdirSync(updateTmpDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(updateTmpDir, "marker"), "tmp");
    const inputs = [
      `SOURCE_APP='${sourceApp}'`,
      `APP_PATH='${appPath}'`,
      `REOPEN=${options.reopen}`,
      `UPDATE_TMP_DIR='${updateTmpDir}'`,
    ].join("\n");
    const immortalPrelude =
      options.immortalStalePostSwapInstance || options.immortalStaleOnReopen
        ? `kill() {
  if [ -f "$STUB_STALE_PID_FILE" ] && [ "$2" = "$(cat "$STUB_STALE_PID_FILE")" ]; then
    return 0
  fi
  if [ "$STUB_IMMORTAL_REOPEN" = 1 ] && [ -f "$STUB_NEW_PID_FILE" ] && [ "$2" = "$(cat "$STUB_NEW_PID_FILE")" ]; then
    return 0
  fi
  command kill "$@"
}`
        : "";
    const result = NodeChildProcess.spawnSync(
      "/bin/sh",
      ["-c", `set -eu\n${immortalPrelude}\n${inputs}\n${APP_SWAP_SCRIPT}`],
      {
        encoding: "utf8",
        env: {
          PATH: `${bin}:/usr/bin:/bin`,
          HOME: root,
          APP_PATH: victim,
          UPDATE_TMP_DIR: victim,
          STUB_LOG: log,
          STUB_TMP_DIR: updateTmpDir,
          STUB_GUI_PID: guiPid,
          STUB_NEW_PID_FILE: newPidFile,
          STUB_REAPPEAR_PID_FILE: reappearPidFile,
          STUB_STALE_PID_FILE: stalePidFile,
          STUB_LAUNCHCTL_LIST_FILE: launchctlListFile,
          STUB_DROP_SEEN_FILE: dropSeenFile,
          STUB_DROP_LABEL_AFTER_VERIFY: options.dropLabelAfterVerify ? "1" : "0",
          STUB_OPEN_COUNT_FILE: openCountFile,
          STUB_LS_LAG_FILE: lsLagFile,
          STUB_OPEN_NOOP_COUNT: String(options.openNoopCount ?? 0),
          STUB_IGNORE_QUIT: options.ignoreQuit ? "1" : "0",
          STUB_DOCK_CLICK_ON_QUIT: options.dockClickOnQuit ? "1" : "0",
          STUB_SEND_HUP: options.sendHupOnQuit ? "1" : "0",
          STUB_SPAWN_STALE_ON_INSTALL:
            options.stalePostSwapInstance || options.immortalStalePostSwapInstance ? "1" : "0",
          STUB_STALE_OPEN_ONCE: options.staleOpenOnce || options.immortalStaleOnReopen ? "1" : "0",
          STUB_IMMORTAL_REOPEN: options.immortalStaleOnReopen ? "1" : "0",
          STUB_OMIT_LAUNCHCTL_ON_OPEN: options.omitLaunchctlOnOpen ? "1" : "0",
          STUB_FAST_SLEEP:
            options.ignoreQuit ||
            options.lsLagPolls ||
            options.openNoopCount ||
            options.staleOpenOnce ||
            options.omitLaunchctlOnOpen ||
            options.stalePostSwapInstance ||
            options.immortalStalePostSwapInstance ||
            options.immortalStaleOnReopen ||
            options.dropLabelAfterVerify ||
            options.existingLockHolder
              ? "1"
              : "0",
          STUB_DESKTOP: options.desktop === false ? "0" : "1",
          ...(options.allowNoDesktopSession ? { VELO_ALLOW_NO_DESKTOP_SESSION: "1" } : {}),
          STUB_SERVICE_PRINT: "0",
          ...(options.serviceLabel ? { STUB_SERVICE_LABEL: options.serviceLabel } : {}),
          STUB_FAIL_INSTALL: options.failInstall ? "1" : "0",
          STUB_FAIL_ROLLBACK: options.failRollback ? "1" : "0",
        },
      },
    );
    const leftovers = NodeFS.readdirSync(NodePath.dirname(appPath)).filter(
      (name) => name !== "Velo.app",
    );
    const preservedBackup = leftovers
      .map((name) => NodePath.join(NodePath.dirname(appPath), name, "previous", "version"))
      .find((candidate) => NodeFS.existsSync(candidate));
    const reappearedPid = NodeFS.existsSync(reappearPidFile)
      ? NodeFS.readFileSync(reappearPidFile, "utf8").trim()
      : "";
    let reappearedAlive = false;
    if (reappearedPid) {
      try {
        process.kill(Number(reappearedPid), 0);
        reappearedAlive = true;
      } catch {
        reappearedAlive = false;
      }
    }
    const stalePidFromInstall = NodeFS.existsSync(stalePidFile)
      ? NodeFS.readFileSync(stalePidFile, "utf8").trim()
      : "";
    if (stalePidFromInstall) extraPids.push(stalePidFromInstall);
    const staleAlive = extraPids.some((pid) => {
      try {
        process.kill(Number(pid), 0);
        return true;
      } catch {
        return false;
      }
    });
    let devBuildAlive = false;
    if (devBuildPid) {
      try {
        process.kill(Number(devBuildPid), 0);
        devBuildAlive = true;
      } catch {
        devBuildAlive = false;
      }
    }
    const newPid = NodeFS.existsSync(newPidFile)
      ? NodeFS.readFileSync(newPidFile, "utf8").trim()
      : "";
    let newPidAlive = false;
    if (newPid) {
      try {
        process.kill(Number(newPid), 0);
        newPidAlive = true;
      } catch {
        newPidAlive = false;
      }
    }
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      version: NodeFS.existsSync(appPath)
        ? NodeFS.readFileSync(NodePath.join(appPath, "version"), "utf8")
        : null,
      preservedBackupVersion: preservedBackup ? NodeFS.readFileSync(preservedBackup, "utf8") : null,
      newPidAlive,
      victimIntact: NodeFS.existsSync(NodePath.join(victim, "README")),
      calls: NodeFS.readFileSync(log, "utf8").trim().split("\n").filter(Boolean),
      leftovers,
      reappearedAlive,
      staleAlive,
      devBuildAlive,
    };
  } finally {
    const pidsToKill = [
      guiPid,
      ...extraPids,
      NodeFS.existsSync(newPidFile) ? NodeFS.readFileSync(newPidFile, "utf8").trim() : "",
      NodeFS.existsSync(reappearPidFile) ? NodeFS.readFileSync(reappearPidFile, "utf8").trim() : "",
    ];
    for (const pidText of pidsToKill) {
      if (pidText) {
        try {
          process.kill(Number(pidText), "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

it("quits only the open app, swaps the bundle, restarts the service and reopens", () => {
  const run = runSwap({ running: true, reopen: "if-running" });
  expect(run.status, run.output).toBe(0);
  expect(run.version).toBe("new");
  expect(run.calls).toEqual([
    "osascript",
    "lsregister -f",
    "launchctl print",
    "launchctl kickstart",
    "open",
  ]);
  expect(run.output).toContain("Velo relaunched (pid");
  expect(run.leftovers).toEqual([]);
  expect(run.victimIntact).toBe(true);
});

it("restarts a service still registered under the label from before the rename", () => {
  const run = runSwap({
    running: true,
    reopen: "if-running",
    serviceLabel: "com.markwai.mtalk.service",
  });
  expect(run.status, run.output).toBe(0);
  expect(run.calls).toEqual([
    "osascript",
    "lsregister -f",
    "launchctl print",
    "launchctl print",
    "launchctl kickstart",
    "kickstart com.markwai.mtalk.service",
    "open",
  ]);
});

it("swaps without stalling on a dead LaunchServices pid and uses open -n immediately", () => {
  const run = runSwap({ running: true, reopen: "always", lsLagPolls: 5, openNoopCount: 2 });
  expect(run.status, run.output).toBe(0);
  expect(run.version).toBe("new");
  // Swap and first open -n happen immediately without waiting for LaunchServices to clear the dead pid.
  expect(run.calls).toEqual([
    "osascript",
    "lsregister -f",
    "launchctl print",
    "launchctl kickstart",
    "open -n",
    "ls-cleared",
    "open -n",
    "open -n",
  ]);
  expect(run.output).toContain("Velo relaunched (pid");
});

it("quits an app reopened via Dock during quit before swapping the bundle", () => {
  const run = runSwap({ running: true, reopen: "always", dockClickOnQuit: true });
  expect(run.status, run.output).toBe(0);
  expect(run.version).toBe("new");
  expect(run.reappearedAlive).toBe(false);
  expect(run.calls).toEqual([
    "osascript",
    "dock-reopened",
    "osascript",
    "lsregister -f",
    "launchctl print",
    "launchctl kickstart",
    "open",
  ]);
  expect(run.output).toContain("Velo relaunched (pid");
  expect(run.leftovers).toEqual([]);
});

it("stops a stale-inode instance before deleting the previous bundle and launches the new inode", () => {
  const run = runSwap({ running: false, reopen: "always", stalePostSwapInstance: true });
  expect(run.status, run.output).toBe(0);
  expect(run.version).toBe("new");
  expect(run.staleAlive).toBe(false);
  expect(run.output).toContain("still running previous bundle");
  expect(run.output).toContain("Velo relaunched (pid");
  expect(run.calls).toContain("stale-spawned-on-install");
  expect(run.leftovers).toEqual([]);
});

it("rejects and restarts a stale-inode process observed during reopen", () => {
  const run = runSwap({
    running: true,
    reopen: "always",
    withExecutable: true,
    staleOpenOnce: true,
  });
  expect(run.status, run.output).toBe(0);
  expect(run.version).toBe("new");
  expect(run.output).toContain("launched with stale bundle");
  expect(run.output).toContain("Velo relaunched (pid");
  expect(run.calls).toEqual([
    "osascript",
    "lsregister -f",
    "launchctl print",
    "launchctl kickstart",
    "open",
    "open -n",
  ]);
});

it("survives SIGHUP once quitting Velo starts", () => {
  const run = runSwap({ running: true, reopen: "always", sendHupOnQuit: true });
  expect(run.status, run.output).toBe(0);
  expect(run.version).toBe("new");
  expect(run.output).toContain("Velo relaunched (pid");
  expect(run.leftovers).toEqual([]);
});

it("refuses a concurrent swap when another live swap holds the lock", () => {
  const run = runSwap({ running: false, reopen: "always", existingLockHolder: "live" });
  expect(run.status).not.toBe(0);
  expect(run.version).toBe("old");
  expect(run.output).toContain("Another Velo update is already in progress");
  expect(run.calls).toEqual([]);
  // Must not remove the other swap's lock directory.
  expect(run.leftovers).toContain(".velo-app-swap.lock");
});

it("clears a stale swap lock left by an exited process and finishes normally", () => {
  const run = runSwap({ running: false, reopen: "always", existingLockHolder: "dead" });
  expect(run.status, run.output).toBe(0);
  expect(run.version).toBe("new");
  expect(run.output).toContain("Clearing stale update lock");
  expect(run.leftovers).toEqual([]);
});

it("preserves the previous bundle if a stale-inode process refuses to exit", () => {
  const run = runSwap({
    running: false,
    reopen: "always",
    immortalStalePostSwapInstance: true,
  });
  expect(run.status).not.toBe(0);
  expect(run.version).toBe("new");
  expect(run.preservedBackupVersion).toBe("old");
  expect(run.output).toContain("Previous bundle kept at");
});

it("fails and preserves the previous bundle if a stale-inode process appears during reopen and refuses to exit", () => {
  const run = runSwap({
    running: true,
    reopen: "always",
    withExecutable: true,
    immortalStaleOnReopen: true,
  });
  expect(run.status).not.toBe(0);
  expect(run.version).toBe("new");
  expect(run.preservedBackupVersion).toBe("old");
  expect(run.output).toContain("Stale Velo (pid");
  expect(run.output).toContain("Previous bundle kept at");
  expect(run.output).not.toContain("Updated /");
});

it("writes recovery diagnostics to the durable log when stderr is closed", () => {
  for (const shell of ["/bin/sh", "/bin/bash"]) {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-swap-closed-err-"));
    const log = NodePath.join(root, "calls.log");
    try {
      const bin = NodePath.join(root, "bin");
      NodeFS.mkdirSync(bin);
      for (const [name, body] of Object.entries(STUBS)) {
        NodeFS.writeFileSync(NodePath.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      }
      const appPath = NodePath.join(root, "Applications", "Velo.app");
      NodeFS.mkdirSync(NodePath.join(appPath, "Contents", "MacOS"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(appPath, "version"), "old");
      NodeFS.writeFileSync(NodePath.join(appPath, "Contents", "MacOS", "Velo"), "bin", {
        mode: 0o755,
      });
      const sourceApp = NodePath.join(root, "download", "Velo.app");
      NodeFS.mkdirSync(NodePath.join(sourceApp, "Contents", "MacOS"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(sourceApp, "version"), "new");
      NodeFS.writeFileSync(NodePath.join(sourceApp, "Contents", "MacOS", "Velo"), "bin", {
        mode: 0o755,
      });
      NodeFS.writeFileSync(log, "");
      const inputs = [
        `SOURCE_APP='${sourceApp}'`,
        `APP_PATH='${appPath}'`,
        "REOPEN=always",
        "UPDATE_TMP_DIR=''",
      ].join("\n");
      const result = NodeChildProcess.spawnSync(
        shell,
        ["-c", `exec 2>&-\nset -eu\n${POSIX_CONFIGURED_HOME}\n${inputs}\n${APP_SWAP_SCRIPT}`],
        {
          encoding: "utf8",
          env: {
            PATH: `${bin}:/usr/bin:/bin`,
            HOME: root,
            // A shell set up for upstream T3 Code: its folder is never this app's.
            T3CODE_HOME: NodePath.join(root, ".t3"),
            STUB_LOG: log,
            STUB_GUI_PID: "",
            STUB_DESKTOP: "0",
            STUB_SERVICE_PRINT: "1",
            STUB_FAIL_INSTALL: "0",
            STUB_FAIL_ROLLBACK: "0",
          },
        },
      );
      expect(result.status).not.toBe(0);
      const fallbackLog = NodePath.join(root, ".velo", "userdata", "logs", "mtalk-update.log");
      expect(NodeFS.existsSync(fallbackLog), `${shell} did not create fallback log`).toBe(true);
      expect(NodeFS.readFileSync(fallbackLog, "utf8")).toContain("desktop session");
      expect(NodeFS.existsSync(NodePath.join(root, ".t3"))).toBe(false);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }
});

it("rejects a relaunched pid that cannot be verified against the new bundle inode", () => {
  const run = runSwap({
    running: true,
    reopen: "always",
    withExecutable: true,
    omitLaunchctlOnOpen: true,
  });
  expect(run.status).not.toBe(0);
  expect(run.version).toBe("new");
  expect(run.output).toContain("could not be verified against");
  expect(run.output).toContain("Couldn't reopen Velo");
});

it("fails safely and preserves the previous bundle if the installed executable inode cannot be read", () => {
  const run = runSwap({
    running: false,
    reopen: "always",
    omitExecutable: true,
  });
  expect(run.status).not.toBe(0);
  expect(run.version).toBe("new");
  expect(run.preservedBackupVersion).toBe("old");
  expect(run.output).toContain("Could not determine bundle inode");
  expect(run.output).not.toContain("Updated /");
});

it("does not kill the newly verified app when launchctl label disappears during final verification", () => {
  const run = runSwap({
    running: true,
    reopen: "always",
    dropLabelAfterVerify: true,
  });
  expect(run.status).not.toBe(0);
  expect(run.version).toBe("new");
  expect(run.newPidAlive).toBe(true);
  expect(run.preservedBackupVersion).toBe("old");
  expect(run.output).toContain("bundle identity could not be verified");
  expect(run.output).not.toContain("Updated /");
});

it("does not terminate development builds during a production swap", () => {
  const run = runSwap({
    running: false,
    reopen: "always",
    withExecutable: true,
    runningDevBuild: true,
  });
  expect(run.status, run.output).toBe(0);
  expect(run.version).toBe("new");
  expect(run.devBuildAlive).toBe(true);
});

it("ignores malformed open -n UUID suffixes in launchctl labels", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-swap-bad-uuid-"));
  const badUuidPid = spawnOrphanSleep(false);
  try {
    const bin = NodePath.join(root, "bin");
    NodeFS.mkdirSync(bin);
    const openCountFile = NodePath.join(root, "open-count");
    const appPath = NodePath.join(root, "Applications", "Velo.app");
    const sourceApp = NodePath.join(root, "download", "Velo.app");
    for (const [dir, ver] of [
      [appPath, "old"],
      [sourceApp, "new"],
    ] as const) {
      NodeFS.mkdirSync(NodePath.join(dir, "Contents", "MacOS"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, "version"), ver);
      NodeFS.writeFileSync(NodePath.join(dir, "Contents", "MacOS", "Velo"), "bin", {
        mode: 0o755,
      });
    }
    NodeFS.writeFileSync(
      NodePath.join(bin, "lsappinfo"),
      `#!/bin/sh
case "$*" in
  *com.apple.dock*) echo " pid = 1 !cgsConnection" ;;
  *com.markwai.velo*)
    if [ -f "${openCountFile}" ]; then echo " pid = ${badUuidPid} !cgsConnection"; fi
    ;;
esac
`,
      { mode: 0o755 },
    );
    // Emit both a malformed short UUID (matching installed inodes) and a truncated UUID (different inodes).
    NodeFS.writeFileSync(
      NodePath.join(bin, "launchctl"),
      `#!/bin/sh
if [ "$1" = list ]; then
  if [ -f "${openCountFile}" ]; then
    if [ "$(uname -s)" = Darwin ]; then
      a="$(stat -f '%i' "${appPath}")"
      e="$(stat -f '%i' "${appPath}/Contents/MacOS/Velo")"
    else
      a="$(stat -c '%i' "${appPath}")"
      e="$(stat -c '%i' "${appPath}/Contents/MacOS/Velo")"
    fi
    printf '${badUuidPid}\\t0\\tapplication.com.markwai.velo.%s.%s.a-b-c-d-e\\n' "$a" "$e"
  else
    printf '${badUuidPid}\\t0\\tapplication.com.markwai.velo.1.2.DAC15EEA-75E2-4F52-968E-090A4908C10\\n'
  fi
  exit 0
fi
exit 1
`,
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(NodePath.join(bin, "open"), `#!/bin/sh\necho 1 >"${openCountFile}"\n`, {
      mode: 0o755,
    });
    NodeFS.writeFileSync(NodePath.join(bin, "ditto"), '#!/bin/sh\ncp -R "$1" "$2"\n', {
      mode: 0o755,
    });
    NodeFS.writeFileSync(NodePath.join(bin, "xattr"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(bin, "osascript"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(bin, "lsregister"), "#!/bin/sh\nexit 0\n", {
      mode: 0o755,
    });
    NodeFS.writeFileSync(NodePath.join(bin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const result = NodeChildProcess.spawnSync(
      "/bin/sh",
      [
        "-c",
        `set -eu\nSOURCE_APP='${sourceApp}'\nAPP_PATH='${appPath}'\nREOPEN=always\nUPDATE_TMP_DIR=''\n${APP_SWAP_SCRIPT}`,
      ],
      { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root } },
    );
    const output = result.stdout + result.stderr;
    // Must not terminate the pre-swap truncated-UUID entry and must not accept the short-UUID entry as verified.
    let stillAlive = false;
    try {
      process.kill(Number(badUuidPid), 0);
      stillAlive = true;
    } catch {}
    expect(stillAlive, output).toBe(true);
    expect(result.status, output).not.toBe(0);
    expect(output).toContain("could not be verified against");
    expect(output).not.toContain("Updated /");
  } finally {
    try {
      process.kill(Number(badUuidPid), "SIGKILL");
    } catch {}
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("serializes concurrent stale-lock reclamation so only one updater proceeds", async () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-swap-race-"));
  const newPidFile = NodePath.join(root, "new-gui.pid");
  const launchctlListFile = NodePath.join(root, "launchctl-list.txt");
  const openCountFile = NodePath.join(root, "open-count");
  const log = NodePath.join(root, "calls.log");
  try {
    const bin = NodePath.join(root, "bin");
    NodeFS.mkdirSync(bin);
    for (const [name, body] of Object.entries(STUBS)) {
      NodeFS.writeFileSync(NodePath.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
    const appPath = NodePath.join(root, "Applications", "Velo.app");
    NodeFS.mkdirSync(NodePath.join(appPath, "Contents", "MacOS"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(appPath, "version"), "old");
    NodeFS.writeFileSync(NodePath.join(appPath, "Contents", "MacOS", "Velo"), "bin", {
      mode: 0o755,
    });
    const sourceApp = NodePath.join(root, "download", "Velo.app");
    NodeFS.mkdirSync(NodePath.join(sourceApp, "Contents", "MacOS"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(sourceApp, "version"), "new");
    NodeFS.writeFileSync(NodePath.join(sourceApp, "Contents", "MacOS", "Velo"), "bin", {
      mode: 0o755,
    });
    const lockDir = NodePath.join(NodePath.dirname(appPath), ".velo-app-swap.lock");
    NodeFS.mkdirSync(lockDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(lockDir, "pid"), "999999\n");
    NodeFS.writeFileSync(launchctlListFile, "");
    NodeFS.writeFileSync(log, "");
    const inputs = [
      `SOURCE_APP='${sourceApp}'`,
      `APP_PATH='${appPath}'`,
      "REOPEN=never",
      "UPDATE_TMP_DIR=''",
    ].join("\n");
    const runOne = (callerName: string) =>
      new Promise<{ status: number | null; output: string }>((resolve) => {
        const callerHome = NodePath.join(root, `home-${callerName}`);
        const callerMtalkHome = NodePath.join(root, `mtalk-${callerName}`);
        NodeFS.mkdirSync(callerHome, { recursive: true });
        NodeFS.mkdirSync(callerMtalkHome, { recursive: true });
        const child = NodeChildProcess.spawn(
          "/bin/sh",
          ["-c", `set -eu\n${inputs}\n${APP_SWAP_SCRIPT}`],
          {
            env: {
              PATH: `${bin}:/usr/bin:/bin`,
              HOME: callerHome,
              VELO_HOME: callerMtalkHome,
              STUB_LOG: log,
              STUB_GUI_PID: "",
              STUB_NEW_PID_FILE: newPidFile,
              STUB_LAUNCHCTL_LIST_FILE: launchctlListFile,
              STUB_OPEN_COUNT_FILE: openCountFile,
              STUB_OPEN_NOOP_COUNT: "0",
              STUB_IGNORE_QUIT: "0",
              STUB_FAST_SLEEP: "0",
              STUB_DESKTOP: "1",
              STUB_SERVICE_PRINT: "1",
              STUB_FAIL_INSTALL: "0",
              STUB_FAIL_ROLLBACK: "0",
              STUB_SLOW_DITTO: "1",
            },
          },
        );
        let output = "";
        child.stdout.on("data", (d) => (output += String(d)));
        child.stderr.on("data", (d) => (output += String(d)));
        child.on("close", (status) => resolve({ status, output }));
      });
    const results = await Promise.all([runOne("a"), runOne("b")]);
    const succeeded = results.filter((r) => r.status === 0);
    const failed = results.filter((r) => r.status !== 0);
    expect(succeeded.length, JSON.stringify(results)).toBe(1);
    expect(failed.length, JSON.stringify(results)).toBe(1);
    expect(failed[0]?.output).toContain("Another Velo update is already in progress");
    expect(NodeFS.readFileSync(NodePath.join(appPath, "version"), "utf8")).toBe("new");
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("preserves the backup and reports post-install failure on SIGTERM right after replacement rename", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-swap-sigterm-mv-"));
  try {
    const bin = NodePath.join(root, "bin");
    NodeFS.mkdirSync(bin);
    NodeFS.writeFileSync(
      NodePath.join(bin, "lsappinfo"),
      '#!/bin/sh\ncase "$*" in *com.apple.dock*) echo " pid = 1 !cgsConnection";; esac\n',
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(NodePath.join(bin, "launchctl"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(bin, "ditto"), '#!/bin/sh\ncp -R "$1" "$2"\n', {
      mode: 0o755,
    });
    NodeFS.writeFileSync(NodePath.join(bin, "xattr"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(bin, "osascript"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    NodeFS.writeFileSync(
      NodePath.join(bin, "mv"),
      '#!/bin/sh\n/bin/mv "$@"\nrc=$?\ncase "$1" in */.velo-update.*/staged) kill -TERM "$SWAP_PID"; /bin/sleep 0.1 ;; esac\nexit $rc\n',
      { mode: 0o755 },
    );
    const appPath = NodePath.join(root, "Applications", "Velo.app");
    const sourceApp = NodePath.join(root, "download", "Velo.app");
    for (const [dir, ver] of [
      [appPath, "old"],
      [sourceApp, "new"],
    ] as const) {
      NodeFS.mkdirSync(NodePath.join(dir, "Contents", "MacOS"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, "version"), ver);
      NodeFS.writeFileSync(NodePath.join(dir, "Contents", "MacOS", "Velo"), "bin", {
        mode: 0o755,
      });
    }
    const result = NodeChildProcess.spawnSync(
      "/bin/sh",
      [
        "-c",
        `set -eu\nexport SWAP_PID="$$"\nSOURCE_APP='${sourceApp}'\nAPP_PATH='${appPath}'\nREOPEN=always\nUPDATE_TMP_DIR=''\n${APP_SWAP_SCRIPT}`,
      ],
      { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root } },
    );
    const output = result.stdout + result.stderr;
    const leftovers = NodeFS.readdirSync(NodePath.dirname(appPath)).filter(
      (name) => name !== "Velo.app",
    );
    const backup = leftovers
      .map((name) => NodePath.join(NodePath.dirname(appPath), name, "previous", "version"))
      .find((p) => NodeFS.existsSync(p));
    expect(result.status).not.toBe(0);
    expect(NodeFS.readFileSync(NodePath.join(appPath, "version"), "utf8")).toBe("new");
    expect(backup ? NodeFS.readFileSync(backup, "utf8") : null).toBe("old");
    expect(output).toContain("The new Velo is installed, but a step after that failed");
    expect(output).not.toContain("installed app is unchanged");
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("preserves the backup unconditionally when an unkillable stale pid vanishes from registries", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-swap-vanish-stale-"));
  const stalePid = spawnOrphanSleep(false);
  try {
    const bin = NodePath.join(root, "bin");
    NodeFS.mkdirSync(bin);
    const stateFile = NodePath.join(root, "state");
    NodeFS.writeFileSync(
      NodePath.join(bin, "lsappinfo"),
      `#!/bin/sh
case "$*" in
  *com.apple.dock*) echo " pid = 1 !cgsConnection" ;;
  *com.markwai.velo*)
    if [ -f "${stateFile}" ] && [ "$(cat "${stateFile}")" = "shown" ]; then
      echo " pid = ${stalePid} !cgsConnection"
    fi
    ;;
esac
`,
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(
      NodePath.join(bin, "launchctl"),
      `#!/bin/sh
if [ "$1" = list ]; then
  if [ -f "${stateFile}" ] && [ "$(cat "${stateFile}")" = "shown" ]; then
    printf '${stalePid}\\t0\\tapplication.com.markwai.velo.1.2\\n'
  fi
  exit 0
fi
exit 1
`,
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(NodePath.join(bin, "open"), `#!/bin/sh\necho shown >"${stateFile}"\n`, {
      mode: 0o755,
    });
    NodeFS.writeFileSync(NodePath.join(bin, "ditto"), '#!/bin/sh\ncp -R "$1" "$2"\n', {
      mode: 0o755,
    });
    NodeFS.writeFileSync(NodePath.join(bin, "xattr"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(bin, "osascript"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(bin, "lsregister"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(bin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const appPath = NodePath.join(root, "Applications", "Velo.app");
    const sourceApp = NodePath.join(root, "download", "Velo.app");
    for (const [dir, ver] of [
      [appPath, "old"],
      [sourceApp, "new"],
    ] as const) {
      NodeFS.mkdirSync(NodePath.join(dir, "Contents", "MacOS"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, "version"), ver);
      NodeFS.writeFileSync(NodePath.join(dir, "Contents", "MacOS", "Velo"), "bin", {
        mode: 0o755,
      });
    }
    const prelude = `kill() {
  if [ "$2" = "${stalePid}" ]; then
    if [ "$1" = "-KILL" ]; then echo vanished >"${stateFile}"; fi
    return 0
  fi
  command kill "$@"
}`;
    const result = NodeChildProcess.spawnSync(
      "/bin/sh",
      [
        "-c",
        `set -eu\n${prelude}\nSOURCE_APP='${sourceApp}'\nAPP_PATH='${appPath}'\nREOPEN=always\nUPDATE_TMP_DIR=''\n${APP_SWAP_SCRIPT}`,
      ],
      { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root } },
    );
    const output = result.stdout + result.stderr;
    const leftovers = NodeFS.readdirSync(NodePath.dirname(appPath)).filter(
      (name) => name !== "Velo.app",
    );
    const backup = leftovers
      .map((name) => NodePath.join(NodePath.dirname(appPath), name, "previous", "version"))
      .find((p) => NodeFS.existsSync(p));
    expect(result.status).not.toBe(0);
    expect(backup ? NodeFS.readFileSync(backup, "utf8") : null).toBe("old");
    expect(output).not.toContain("Updated /");
  } finally {
    try {
      process.kill(Number(stalePid), "SIGKILL");
    } catch {}
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("retains the backup and refuses success when an unverified live pid appears before a later verified launch", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-swap-unverified-track-"));
  const unverifiedPid = spawnOrphanSleep(false);
  const verifiedPid = spawnOrphanSleep(false);
  try {
    const bin = NodePath.join(root, "bin");
    NodeFS.mkdirSync(bin);
    const openCountFile = NodePath.join(root, "open-count");
    const lsCountFile = NodePath.join(root, "ls-count");
    const appPath = NodePath.join(root, "Applications", "Velo.app");
    const sourceApp = NodePath.join(root, "download", "Velo.app");
    for (const [dir, ver] of [
      [appPath, "old"],
      [sourceApp, "new"],
    ] as const) {
      NodeFS.mkdirSync(NodePath.join(dir, "Contents", "MacOS"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, "version"), ver);
      NodeFS.writeFileSync(NodePath.join(dir, "Contents", "MacOS", "Velo"), "bin", {
        mode: 0o755,
      });
    }
    // Attempt 1: lsappinfo shows unverifiedPid on poll 1 only (empty launchctl), then hides it.
    // Attempt 2: launchctl reports verifiedPid with matching inode while unverifiedPid is still alive.
    NodeFS.writeFileSync(
      NodePath.join(bin, "lsappinfo"),
      `#!/bin/sh
case "$*" in
  *com.apple.dock*) echo " pid = 1 !cgsConnection" ;;
  *com.markwai.velo*)
    if [ -f "${openCountFile}" ] && [ "$(cat "${openCountFile}")" = "1" ]; then
      c=0
      [ -f "${lsCountFile}" ] && c="$(cat "${lsCountFile}")"
      c=$((c + 1))
      echo "$c" >"${lsCountFile}"
      if [ "$c" -eq 1 ]; then echo " pid = ${unverifiedPid} !cgsConnection"; fi
    fi
    ;;
esac
`,
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(
      NodePath.join(bin, "launchctl"),
      `#!/bin/sh
if [ "$1" = list ]; then
  if [ -f "${openCountFile}" ] && [ "$(cat "${openCountFile}")" -ge 2 ]; then
    if [ "$(uname -s)" = Darwin ]; then
      a="$(stat -f '%i' "${appPath}")"
      e="$(stat -f '%i' "${appPath}/Contents/MacOS/Velo")"
    else
      a="$(stat -c '%i' "${appPath}")"
      e="$(stat -c '%i' "${appPath}/Contents/MacOS/Velo")"
    fi
    printf '${verifiedPid}\\t0\\tapplication.com.markwai.velo.%s.%s\\n' "$a" "$e"
  fi
  exit 0
fi
exit 1
`,
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(
      NodePath.join(bin, "open"),
      `#!/bin/sh
c=0
[ -f "${openCountFile}" ] && c="$(cat "${openCountFile}")"
c=$((c + 1))
echo "$c" >"${openCountFile}"
`,
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(NodePath.join(bin, "ditto"), '#!/bin/sh\ncp -R "$1" "$2"\n', {
      mode: 0o755,
    });
    NodeFS.writeFileSync(NodePath.join(bin, "xattr"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(bin, "osascript"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(bin, "lsregister"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(bin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const result = NodeChildProcess.spawnSync(
      "/bin/sh",
      [
        "-c",
        `set -eu\nSOURCE_APP='${sourceApp}'\nAPP_PATH='${appPath}'\nREOPEN=always\nUPDATE_TMP_DIR=''\n${APP_SWAP_SCRIPT}`,
      ],
      { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root } },
    );
    const output = result.stdout + result.stderr;
    const leftovers = NodeFS.readdirSync(NodePath.dirname(appPath)).filter(
      (name) => name !== "Velo.app",
    );
    const backup = leftovers
      .map((name) => NodePath.join(NodePath.dirname(appPath), name, "previous", "version"))
      .find((p) => NodeFS.existsSync(p));
    expect(result.status).not.toBe(0);
    expect(backup ? NodeFS.readFileSync(backup, "utf8") : null).toBe("old");
    expect(output).toContain("still running and could not be verified");
    expect(output).not.toContain("Updated /");
  } finally {
    for (const pid of [unverifiedPid, verifiedPid]) {
      try {
        process.kill(Number(pid), "SIGKILL");
      } catch {}
    }
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("tracks a live unverified pid observed on the pre-open query and preserves the backup on both verified and failed reopen", () => {
  for (const mode of ["later-verified", "reopen-fails"] as const) {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `mtalk-swap-preopen-${mode}-`));
    const unverifiedPid = spawnOrphanSleep(false);
    const verifiedPid = mode === "later-verified" ? spawnOrphanSleep(false) : "";
    try {
      const bin = NodePath.join(root, "bin");
      NodeFS.mkdirSync(bin);
      const openCountFile = NodePath.join(root, "open-count");
      const lsCountFile = NodePath.join(root, "ls-count");
      const appPath = NodePath.join(root, "Applications", "Velo.app");
      const sourceApp = NodePath.join(root, "download", "Velo.app");
      for (const [dir, ver] of [
        [appPath, "old"],
        [sourceApp, "new"],
      ] as const) {
        NodeFS.mkdirSync(NodePath.join(dir, "Contents", "MacOS"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(dir, "version"), ver);
        NodeFS.writeFileSync(NodePath.join(dir, "Contents", "MacOS", "Velo"), "bin", {
          mode: 0o755,
        });
      }
      // On attempt 1 (openCount=1), lsappinfo returns empty for all 20 polls, then returns unverifiedPid
      // ONLY on the 21st query (the pre-open stale_ls_pid read at the start of attempt 2) and hides it thereafter.
      NodeFS.writeFileSync(
        NodePath.join(bin, "lsappinfo"),
        `#!/bin/sh
case "$*" in
  *com.apple.dock*) echo " pid = 1 !cgsConnection" ;;
  *com.markwai.velo*)
    if [ -f "${openCountFile}" ]; then
      c=0
      [ -f "${lsCountFile}" ] && c="$(cat "${lsCountFile}")"
      c=$((c + 1))
      echo "$c" >"${lsCountFile}"
      if [ "$c" -eq 21 ]; then echo " pid = ${unverifiedPid} !cgsConnection"; fi
    fi
    ;;
esac
`,
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(
        NodePath.join(bin, "launchctl"),
        `#!/bin/sh
if [ "$1" = list ]; then
  if [ "${mode}" = "later-verified" ] && [ -f "${openCountFile}" ] && [ "$(cat "${openCountFile}")" -ge 2 ]; then
    if [ "$(uname -s)" = Darwin ]; then
      a="$(stat -f '%i' "${appPath}")"
      e="$(stat -f '%i' "${appPath}/Contents/MacOS/Velo")"
    else
      a="$(stat -c '%i' "${appPath}")"
      e="$(stat -c '%i' "${appPath}/Contents/MacOS/Velo")"
    fi
    printf '${verifiedPid}\\t0\\tapplication.com.markwai.velo.%s.%s\\n' "$a" "$e"
  fi
  exit 0
fi
exit 1
`,
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(
        NodePath.join(bin, "open"),
        `#!/bin/sh
c=0
[ -f "${openCountFile}" ] && c="$(cat "${openCountFile}")"
c=$((c + 1))
echo "$c" >"${openCountFile}"
`,
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(NodePath.join(bin, "ditto"), '#!/bin/sh\ncp -R "$1" "$2"\n', {
        mode: 0o755,
      });
      NodeFS.writeFileSync(NodePath.join(bin, "xattr"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      NodeFS.writeFileSync(NodePath.join(bin, "osascript"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      NodeFS.writeFileSync(NodePath.join(bin, "lsregister"), "#!/bin/sh\nexit 0\n", {
        mode: 0o755,
      });
      NodeFS.writeFileSync(NodePath.join(bin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const result = NodeChildProcess.spawnSync(
        "/bin/sh",
        [
          "-c",
          `set -eu\nSOURCE_APP='${sourceApp}'\nAPP_PATH='${appPath}'\nREOPEN=always\nUPDATE_TMP_DIR=''\n${APP_SWAP_SCRIPT}`,
        ],
        { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root } },
      );
      const output = result.stdout + result.stderr;
      const leftovers = NodeFS.readdirSync(NodePath.dirname(appPath)).filter(
        (name) => name !== "Velo.app",
      );
      const backup = leftovers
        .map((name) => NodePath.join(NodePath.dirname(appPath), name, "previous", "version"))
        .find((p) => NodeFS.existsSync(p));
      expect(result.status, `${mode}: ${output}`).not.toBe(0);
      expect(backup ? NodeFS.readFileSync(backup, "utf8") : null, `${mode}: ${output}`).toBe("old");
      expect(output).not.toContain("Updated /");
    } finally {
      for (const pid of [unverifiedPid, verifiedPid]) {
        if (pid) {
          try {
            process.kill(Number(pid), "SIGKILL");
          } catch {}
        }
      }
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }
});

it("relaunches when a newly verified process exits during stale-instance cleanup", () => {
  const root = NodeFS.mkdtempSync(
    NodePath.join(NodeOS.tmpdir(), "mtalk-swap-relaunch-after-stale-"),
  );
  const firstNewPid = spawnOrphanSleep(false);
  const secondNewPid = spawnOrphanSleep(false);
  const stalePid = spawnOrphanSleep(false);
  try {
    const bin = NodePath.join(root, "bin");
    NodeFS.mkdirSync(bin);
    const openCountFile = NodePath.join(root, "open-count");
    const firstKilledFile = NodePath.join(root, "first-killed");
    const appPath = NodePath.join(root, "Applications", "Velo.app");
    const sourceApp = NodePath.join(root, "download", "Velo.app");
    for (const [dir, ver] of [
      [appPath, "old"],
      [sourceApp, "new"],
    ] as const) {
      NodeFS.mkdirSync(NodePath.join(dir, "Contents", "MacOS"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, "version"), ver);
      NodeFS.writeFileSync(NodePath.join(dir, "Contents", "MacOS", "Velo"), "bin", {
        mode: 0o755,
      });
    }
    NodeFS.writeFileSync(
      NodePath.join(bin, "lsappinfo"),
      '#!/bin/sh\ncase "$*" in *com.apple.dock*) echo " pid = 1 !cgsConnection";; esac\n',
      { mode: 0o755 },
    );
    // On attempt 1: reports both firstNewPid (expected label) and stalePid (stale label);
    // once stalePid is killed (simulating single-instance exit of firstNewPid), kills firstNewPid too.
    // On attempt 2: reports secondNewPid (expected label) staying alive.
    NodeFS.writeFileSync(
      NodePath.join(bin, "launchctl"),
      `#!/bin/sh
if [ "$1" = list ]; then
  c=0
  [ -f "${openCountFile}" ] && c="$(cat "${openCountFile}")"
  if [ "$c" -ge 1 ]; then
    if [ "$(uname -s)" = Darwin ]; then
      a="$(stat -f '%i' "${appPath}")"
      e="$(stat -f '%i' "${appPath}/Contents/MacOS/Velo")"
    else
      a="$(stat -c '%i' "${appPath}")"
      e="$(stat -c '%i' "${appPath}/Contents/MacOS/Velo")"
    fi
    if [ "$c" -eq 1 ]; then
      if kill -0 "${stalePid}" 2>/dev/null; then
        printf '${stalePid}\\t0\\tapplication.com.markwai.velo.1.2\\n'
      elif [ ! -f "${firstKilledFile}" ]; then
        echo 1 >"${firstKilledFile}"
        kill -KILL "${firstNewPid}" 2>/dev/null || true
      fi
      if kill -0 "${firstNewPid}" 2>/dev/null; then
        printf '${firstNewPid}\\t0\\tapplication.com.markwai.velo.%s.%s\\n' "$a" "$e"
      fi
    elif kill -0 "${secondNewPid}" 2>/dev/null; then
      printf '${secondNewPid}\\t0\\tapplication.com.markwai.velo.%s.%s\\n' "$a" "$e"
    fi
  fi
  exit 0
fi
exit 1
`,
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(
      NodePath.join(bin, "open"),
      `#!/bin/sh
c=0
[ -f "${openCountFile}" ] && c="$(cat "${openCountFile}")"
c=$((c + 1))
echo "$c" >"${openCountFile}"
`,
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(NodePath.join(bin, "ditto"), '#!/bin/sh\ncp -R "$1" "$2"\n', {
      mode: 0o755,
    });
    NodeFS.writeFileSync(NodePath.join(bin, "xattr"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(bin, "osascript"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(bin, "lsregister"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(bin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const result = NodeChildProcess.spawnSync(
      "/bin/sh",
      [
        "-c",
        `set -eu\nSOURCE_APP='${sourceApp}'\nAPP_PATH='${appPath}'\nREOPEN=always\nUPDATE_TMP_DIR=''\n${APP_SWAP_SCRIPT}`,
      ],
      { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root } },
    );
    const output = result.stdout + result.stderr;
    expect(result.status, output).toBe(0);
    expect(output).toContain("exited during stale-instance cleanup; relaunching");
    expect(output).toContain(`Velo relaunched (pid ${secondNewPid})`);
    expect(output).toContain("Updated ");
    expect(NodeFS.readFileSync(openCountFile, "utf8").trim()).toBe("2");
  } finally {
    for (const pid of [firstNewPid, secondNewPid, stalePid]) {
      try {
        process.kill(Number(pid), "SIGKILL");
      } catch {}
    }
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("falls back to the durable update log when stdout/stderr closes mid-swap (PTY close)", () => {
  for (const shell of ["/bin/sh", "/bin/bash"]) {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-swap-pty-"));
    const newPidFile = NodePath.join(root, "new-gui.pid");
    const launchctlListFile = NodePath.join(root, "launchctl-list.txt");
    const openCountFile = NodePath.join(root, "open-count");
    const log = NodePath.join(root, "calls.log");
    let guiPid = "";
    try {
      const bin = NodePath.join(root, "bin");
      NodeFS.mkdirSync(bin);
      for (const [name, body] of Object.entries(STUBS)) {
        NodeFS.writeFileSync(NodePath.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      }
      const appPath = NodePath.join(root, "Applications", "Velo.app");
      NodeFS.mkdirSync(NodePath.join(appPath, "Contents", "MacOS"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(appPath, "version"), "old");
      NodeFS.writeFileSync(NodePath.join(appPath, "Contents", "MacOS", "Velo"), "bin", {
        mode: 0o755,
      });
      const sourceApp = NodePath.join(root, "download", "Velo.app");
      NodeFS.mkdirSync(NodePath.join(sourceApp, "Contents", "MacOS"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(sourceApp, "version"), "new");
      NodeFS.writeFileSync(NodePath.join(sourceApp, "Contents", "MacOS", "Velo"), "bin", {
        mode: 0o755,
      });
      guiPid = spawnOrphanSleep(false);
      NodeFS.writeFileSync(launchctlListFile, "");
      NodeFS.writeFileSync(log, "");
      const scriptFile = NodePath.join(root, "swap.sh");
      const inputs = [
        `SOURCE_APP='${sourceApp}'`,
        `APP_PATH='${appPath}'`,
        "REOPEN=always",
        "UPDATE_TMP_DIR=''",
      ].join("\n");
      NodeFS.writeFileSync(
        scriptFile,
        `set -eu\n${POSIX_CONFIGURED_HOME}\n${inputs}\n${APP_SWAP_SCRIPT}\n`,
        { mode: 0o755 },
      );
      const env = {
        PATH: `${bin}:/usr/bin:/bin`,
        HOME: root,
        STUB_LOG: log,
        STUB_GUI_PID: guiPid,
        STUB_NEW_PID_FILE: newPidFile,
        STUB_LAUNCHCTL_LIST_FILE: launchctlListFile,
        STUB_OPEN_COUNT_FILE: openCountFile,
        STUB_OPEN_NOOP_COUNT: "0",
        STUB_IGNORE_QUIT: "0",
        STUB_SEND_HUP: "1",
        STUB_FAST_SLEEP: "0",
        STUB_DESKTOP: "1",
        STUB_SERVICE_PRINT: "1",
        STUB_FAIL_INSTALL: "0",
        STUB_FAIL_ROLLBACK: "0",
      };
      // Exercise a real closed PTY (EIO on slave writes) when python3 is available, otherwise closed fds.
      const pythonProbe = NodeChildProcess.spawnSync(
        "python3",
        [
          "-c",
          `import os, pty, subprocess, sys
m, s = pty.openpty()
os.close(m)
p = subprocess.run([sys.argv[1], sys.argv[2]], stdin=s, stdout=s, stderr=s)
os.close(s)
sys.exit(p.returncode)`,
          shell,
          scriptFile,
        ],
        { encoding: "utf8", env },
      );
      const status = pythonProbe.error?.message.includes("ENOENT")
        ? NodeChildProcess.spawnSync(shell, ["-c", `exec >&- 2>&-\n. '${scriptFile}'`], {
            encoding: "utf8",
            env,
          }).status
        : pythonProbe.status;
      expect(status, `${shell} failed: ${pythonProbe.stderr ?? ""}`).toBe(0);
      expect(NodeFS.readFileSync(NodePath.join(appPath, "version"), "utf8")).toBe("new");
      const fallbackLog = NodePath.join(root, ".velo", "userdata", "logs", "mtalk-update.log");
      expect(NodeFS.existsSync(fallbackLog)).toBe(true);
      expect(NodeFS.readFileSync(fallbackLog, "utf8")).toContain("Updated");
    } finally {
      for (const pidText of [
        guiPid,
        NodeFS.existsSync(newPidFile) ? NodeFS.readFileSync(newPidFile, "utf8").trim() : "",
      ]) {
        if (pidText) {
          try {
            process.kill(Number(pidText), "SIGKILL");
          } catch {}
        }
      }
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }
});

it("does a single unverified open when VELO_ALLOW_NO_DESKTOP_SESSION=1 hides the desktop session", () => {
  const run = runSwap({
    running: false,
    reopen: "always",
    desktop: false,
    allowNoDesktopSession: true,
  });
  expect(run.status, run.output).toBe(0);
  expect(run.version).toBe("new");
  expect(run.calls).toEqual(["lsregister -f", "launchctl print", "launchctl kickstart", "open"]);
  expect(run.output).toContain("skipping pid check");
});

it("force-kills an app that ignores quit, waits for exit, and relaunches", () => {
  const run = runSwap({ running: true, reopen: "always", ignoreQuit: true });
  expect(run.status, run.output).toBe(0);
  expect(run.version).toBe("new");
  expect(run.output).toContain("sending SIGKILL");
  expect(run.output).toContain("Velo relaunched (pid");
});

it("escalates to open -n after the first failed attempt and fails cleanly if no new pid ever appears", () => {
  const run = runSwap({ running: true, reopen: "always", openNoopCount: 10 });
  expect(run.status).not.toBe(0);
  expect(run.version).toBe("new");
  expect(run.calls).toEqual([
    "osascript",
    "lsregister -f",
    "launchctl print",
    "launchctl kickstart",
    "open",
    "open -n",
    "open -n",
    "open -n",
  ]);
  expect(run.output).toContain("Couldn't reopen Velo");
  expect(run.output).toContain("The new Velo is installed, but a step after that failed");
});

it("leaves a closed app closed unless told to reopen it", () => {
  expect(runSwap({ running: false, reopen: "if-running" }).calls).not.toContain("open");
  expect(runSwap({ running: false, reopen: "always" }).calls).toContain("open");
});

it("puts the old app back and reopens it when the install fails", () => {
  const run = runSwap({ running: true, reopen: "if-running", failInstall: true });
  expect(run.status).not.toBe(0);
  expect(run.version).toBe("old");
  expect(run.calls).toEqual(["osascript", "lsregister -f", "open"]);
  expect(run.leftovers).toEqual([]);
});

it("preserves the previous app backup and skips reopen if rollback also fails", () => {
  const run = runSwap({
    running: true,
    reopen: "if-running",
    failInstall: true,
    failRollback: true,
  });
  expect(run.status).not.toBe(0);
  expect(run.version).toBeNull();
  expect(run.preservedBackupVersion).toBe("old");
  expect(run.output).toContain("previous app kept at");
  expect(run.output).toContain("previous app could not be restored automatically");
  expect(run.calls).toEqual(["osascript"]);
});

it("refuses to touch the app from outside the desktop session", () => {
  const run = runSwap({ running: false, reopen: "always", desktop: false });
  expect(run.status).not.toBe(0);
  expect(run.output).toContain("desktop session");
  expect(run.version).toBe("old");
  expect(run.calls).toEqual([]);
});

it("ships the same swap in every caller, each setting its own inputs to the real app", () => {
  const callers = [
    renderAppSwapHelper({ targetTag: "t", sourceApp: "/s", tmpDir: "/t", reopen: "always" }),
    ...["scripts/update-mtalk-mac.sh", "scripts/mtalk/install-mac-release.sh"].map((script) =>
      NodeFS.readFileSync(NodePath.join(REPO_ROOT, script), "utf8"),
    ),
  ];
  for (const caller of callers) {
    expect(caller).toContain(APP_SWAP_SCRIPT);
    const before = caller.slice(0, caller.indexOf(APP_SWAP_SCRIPT));
    expect(before).toContain(POSIX_CONFIGURED_HOME);
    expect(before).toMatch(/^APP_PATH='?\/Applications\/Velo\.app'?$/m);
    for (const input of ["SOURCE_APP", "REOPEN", "UPDATE_TMP_DIR"]) {
      expect(before).toMatch(new RegExp(`^${input}=`, "m"));
    }
    // Reading the input itself (`${APP_PATH:-…}`) would let an exported variable choose it.
    for (const input of ["APP_PATH", "SOURCE_APP", "REOPEN", "UPDATE_TMP_DIR"]) {
      expect(before).not.toMatch(new RegExp(`\\$\\{?${input}\\b`));
      expect(APP_SWAP_SCRIPT).not.toMatch(new RegExp(`\\$\\{${input}:`));
    }
  }
});
