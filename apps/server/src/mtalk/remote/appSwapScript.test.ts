// @effect-diagnostics-next-line nodeBuiltinImport:off -- Runs the app swap shell script against a temp folder.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Builds the temp folder and stub commands.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Temp folder paths.
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { APP_SWAP_SCRIPT, renderAppSwapHelper } from "./MtalkUpdateService.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../../../..");

// Stand-ins for the macOS commands the swap calls; each logs its call.
const STUBS: Record<string, string> = {
  sleep: `[ "$STUB_FAST_SLEEP" = 1 ] && exit 0; exec /bin/sleep "$@"`,
  lsappinfo: `if [ "$STUB_DESKTOP" != 1 ]; then exit 0; fi
case "$*" in
  *com.apple.dock*) echo ' pid = 652 !cgsConnection' ;;
  *com.markwai.mtalk*)
    if [ -f "$STUB_NEW_PID_FILE" ]; then
      new_pid="$(cat "$STUB_NEW_PID_FILE")"
      if [ -n "$new_pid" ] && kill -0 "$new_pid" 2>/dev/null; then
        echo ' pid = '"$new_pid"' !cgsConnection'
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
if [ "$STUB_IGNORE_QUIT" != 1 ] && [ -n "$STUB_GUI_PID" ]; then kill "$STUB_GUI_PID" 2>/dev/null || true; fi
exit 0`,
  launchctl: `echo "launchctl $1" >>"$STUB_LOG"; [ "$1" = print ] && exit "$STUB_SERVICE_PRINT"; exit 0`,
  lsregister: `echo "lsregister $1" >>"$STUB_LOG"
case "$(ls -A "$(dirname "$2")" 2>/dev/null || true)" in
  *.mtalk-update.*) echo "stage-still-present" >>"$STUB_LOG" ;;
esac
if [ -n "$STUB_TMP_DIR" ] && [ -e "$STUB_TMP_DIR" ]; then echo "tmp-still-present" >>"$STUB_LOG"; fi
exit 0`,
  open: `if [ "$1" = "-a" ] || [ "$2" = "-a" ]; then echo "open -a" >>"$STUB_LOG"; elif [ "$1" = "-n" ]; then echo "open -n" >>"$STUB_LOG"; else echo open >>"$STUB_LOG"; fi
count=0
if [ -f "$STUB_OPEN_COUNT_FILE" ]; then count="$(cat "$STUB_OPEN_COUNT_FILE")"; fi
count=$((count + 1))
echo "$count" >"$STUB_OPEN_COUNT_FILE"
if [ "$count" -gt "$STUB_OPEN_NOOP_COUNT" ]; then
  /bin/sleep 60 >/dev/null 2>&1 &
  echo $! >"$STUB_NEW_PID_FILE"
fi
exit 0`,
  xattr: "exit 0",
  ditto: `case "$2" in */.mtalk-update.*/*.app) echo "transient-app-bundle" >>"$STUB_LOG" ;; esac
cp -R "$1" "$2"`,
  // Fails moving the new bundle into place, and optionally fails the rollback too.
  mv: `case "$1" in */.mtalk-update.*/*.app) echo "transient-app-bundle" >>"$STUB_LOG" ;; esac
case "$2" in */.mtalk-update.*/*.app) echo "transient-app-bundle" >>"$STUB_LOG" ;; esac
case "$1" in */.mtalk-update.*/staged) [ "$STUB_FAIL_INSTALL" = 1 ] && exit 1 ;; esac
case "$1" in */.mtalk-update.*/previous) [ "$STUB_FAIL_ROLLBACK" = 1 ] && exit 1 ;; esac
exec /bin/mv "$@"`,
};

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
}) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-swap-test-"));
  const newPidFile = NodePath.join(root, "new-gui.pid");
  const openCountFile = NodePath.join(root, "open-count");
  const lsLagFile = NodePath.join(root, "ls-lag");
  let guiPid = "";
  try {
    const bin = NodePath.join(root, "bin");
    NodeFS.mkdirSync(bin);
    for (const [name, body] of Object.entries(STUBS)) {
      NodeFS.writeFileSync(NodePath.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
    const appPath = NodePath.join(root, "Applications", "mTalk.app");
    NodeFS.mkdirSync(appPath, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(appPath, "version"), "old");
    const sourceApp = NodePath.join(root, "download", "mTalk.app");
    NodeFS.mkdirSync(sourceApp, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(sourceApp, "version"), "new");
    // Orphaned, so the shell reaps it once killed and `kill -0` sees it gone.
    guiPid = options.running
      ? NodeChildProcess.execFileSync(
          "/bin/sh",
          ["-c", "trap '' TERM; /bin/sleep 60 >/dev/null 2>&1 & echo $!"],
          { encoding: "utf8" },
        ).trim()
      : "";
    if (options.running && !options.ignoreQuit) {
      // Keep default SIGTERM behavior when osascript should quit it normally.
      try {
        process.kill(Number(guiPid), "SIGKILL");
      } catch {}
      guiPid = NodeChildProcess.execFileSync(
        "/bin/sh",
        ["-c", "/bin/sleep 60 >/dev/null 2>&1 & echo $!"],
        { encoding: "utf8" },
      ).trim();
    }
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
    const result = NodeChildProcess.spawnSync(
      "/bin/sh",
      ["-c", `set -eu\n${inputs}\n${APP_SWAP_SCRIPT}`],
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
          STUB_OPEN_COUNT_FILE: openCountFile,
          STUB_LS_LAG_FILE: lsLagFile,
          STUB_OPEN_NOOP_COUNT: String(options.openNoopCount ?? 0),
          STUB_IGNORE_QUIT: options.ignoreQuit ? "1" : "0",
          STUB_FAST_SLEEP:
            options.ignoreQuit || options.lsLagPolls || options.openNoopCount ? "1" : "0",
          STUB_DESKTOP: options.desktop === false ? "0" : "1",
          ...(options.allowNoDesktopSession ? { MTALK_ALLOW_NO_DESKTOP_SESSION: "1" } : {}),
          STUB_SERVICE_PRINT: "0",
          STUB_FAIL_INSTALL: options.failInstall ? "1" : "0",
          STUB_FAIL_ROLLBACK: options.failRollback ? "1" : "0",
        },
      },
    );
    const leftovers = NodeFS.readdirSync(NodePath.dirname(appPath)).filter(
      (name) => name !== "mTalk.app",
    );
    const preservedBackup = leftovers
      .map((name) => NodePath.join(NodePath.dirname(appPath), name, "previous", "version"))
      .find((candidate) => NodeFS.existsSync(candidate));
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      version: NodeFS.existsSync(appPath)
        ? NodeFS.readFileSync(NodePath.join(appPath, "version"), "utf8")
        : null,
      preservedBackupVersion: preservedBackup ? NodeFS.readFileSync(preservedBackup, "utf8") : null,
      victimIntact: NodeFS.existsSync(NodePath.join(victim, "README")),
      calls: NodeFS.readFileSync(log, "utf8").trim().split("\n").filter(Boolean),
      leftovers,
    };
  } finally {
    for (const pidText of [
      guiPid,
      NodeFS.existsSync(newPidFile) ? NodeFS.readFileSync(newPidFile, "utf8").trim() : "",
    ]) {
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
  expect(run.output).toContain("mTalk relaunched (pid");
  expect(run.leftovers).toEqual([]);
  expect(run.victimIntact).toBe(true);
});

it("waits for LaunchServices to clear and retries open until a new pid registers", () => {
  const run = runSwap({ running: true, reopen: "always", lsLagPolls: 3, openNoopCount: 2 });
  expect(run.status, run.output).toBe(0);
  expect(run.version).toBe("new");
  // LaunchServices must clear BEFORE bundle swap / lsregister / service restart / open runs.
  expect(run.calls).toEqual([
    "osascript",
    "ls-cleared",
    "lsregister -f",
    "launchctl print",
    "launchctl kickstart",
    "open",
    "open",
    "open",
  ]);
  expect(run.output).toContain("mTalk relaunched (pid");
});

it("does a single unverified open when MTALK_ALLOW_NO_DESKTOP_SESSION=1 hides the desktop session", () => {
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
  expect(run.output).toContain("mTalk relaunched (pid");
});

it("tries open -n on the final attempt and fails cleanly if no new pid ever appears", () => {
  const run = runSwap({ running: true, reopen: "always", openNoopCount: 10 });
  expect(run.status).not.toBe(0);
  expect(run.version).toBe("new");
  expect(run.calls).toEqual([
    "osascript",
    "lsregister -f",
    "launchctl print",
    "launchctl kickstart",
    "open",
    "open",
    "open",
    "open -n",
  ]);
  expect(run.output).toContain("Couldn't reopen mTalk");
  expect(run.output).toContain("The new mTalk is installed, but a step after that failed");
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
    expect(before).toMatch(/^APP_PATH='?\/Applications\/mTalk\.app'?$/m);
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
