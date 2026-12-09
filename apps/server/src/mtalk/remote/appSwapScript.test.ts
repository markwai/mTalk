// @effect-diagnostics-next-line nodeBuiltinImport:off -- Runs the app swap shell script against a temp folder.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Builds the temp folder and stub commands.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Temp folder paths.
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { APP_SWAP_SCRIPT } from "./MtalkUpdateService.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../../../..");

// Stand-ins for the macOS commands the swap calls; each logs its call.
const STUBS: Record<string, string> = {
  lsappinfo: `case "$*" in
  *com.apple.dock*) [ "$STUB_DESKTOP" = 1 ] && echo ' pid = 652 !cgsConnection' ;;
  *com.markwai.mtalk*) [ -n "$STUB_GUI_PID" ] && echo ' pid = '"$STUB_GUI_PID"' !cgsConnection' ;;
esac
exit 0`,
  osascript: `echo osascript >>"$STUB_LOG"; [ -n "$STUB_GUI_PID" ] && kill "$STUB_GUI_PID"; exit 0`,
  launchctl: `echo "launchctl $1" >>"$STUB_LOG"; [ "$1" = print ] && exit "$STUB_SERVICE_PRINT"; exit 0`,
  open: `echo open >>"$STUB_LOG"`,
  xattr: "exit 0",
  ditto: `cp -R "$1" "$2"`,
  // Fails only moving the new bundle into place, not the rollback.
  mv: `case "$1" in */.mtalk-update.*/mTalk.app) [ "$STUB_FAIL_INSTALL" = 1 ] && exit 1 ;; esac
exec /bin/mv "$@"`,
};

function runSwap(options: {
  readonly running: boolean;
  readonly reopen: "always" | "if-running" | "never";
  readonly desktop?: boolean;
  readonly failInstall?: boolean;
}) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-swap-test-"));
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
    const guiPid = options.running
      ? NodeChildProcess.execFileSync("/bin/sh", ["-c", "sleep 60 >/dev/null 2>&1 & echo $!"], {
          encoding: "utf8",
        }).trim()
      : "";
    const log = NodePath.join(root, "calls.log");
    NodeFS.writeFileSync(log, "");
    const result = NodeChildProcess.spawnSync("/bin/sh", ["-c", `set -eu\n${APP_SWAP_SCRIPT}`], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        HOME: root,
        APP_PATH: appPath,
        SOURCE_APP: sourceApp,
        REOPEN: options.reopen,
        STUB_LOG: log,
        STUB_GUI_PID: guiPid,
        STUB_DESKTOP: options.desktop === false ? "0" : "1",
        STUB_SERVICE_PRINT: "0",
        STUB_FAIL_INSTALL: options.failInstall ? "1" : "0",
      },
    });
    if (guiPid) {
      try {
        process.kill(Number(guiPid), "SIGKILL");
      } catch {
        // Already quit by the osascript stub.
      }
    }
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      version: NodeFS.existsSync(appPath)
        ? NodeFS.readFileSync(NodePath.join(appPath, "version"), "utf8")
        : null,
      calls: NodeFS.readFileSync(log, "utf8").trim().split("\n").filter(Boolean),
      leftovers: NodeFS.readdirSync(NodePath.dirname(appPath)).filter(
        (name) => name !== "mTalk.app",
      ),
    };
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

it("quits only the open app, swaps the bundle, restarts the service and reopens", () => {
  const run = runSwap({ running: true, reopen: "if-running" });
  expect(run.status, run.output).toBe(0);
  expect(run.version).toBe("new");
  expect(run.calls).toEqual(["osascript", "launchctl print", "launchctl kickstart", "open"]);
  expect(run.leftovers).toEqual([]);
});

it("leaves a closed app closed unless told to reopen it", () => {
  expect(runSwap({ running: false, reopen: "if-running" }).calls).not.toContain("open");
  expect(runSwap({ running: false, reopen: "always" }).calls).toContain("open");
});

it("puts the old app back and reopens it when the install fails", () => {
  const run = runSwap({ running: true, reopen: "if-running", failInstall: true });
  expect(run.status).not.toBe(0);
  expect(run.version).toBe("old");
  expect(run.calls).toContain("open");
  expect(run.leftovers).toEqual([]);
});

it("refuses to touch the app from outside the desktop session", () => {
  const run = runSwap({ running: false, reopen: "always", desktop: false });
  expect(run.status).not.toBe(0);
  expect(run.output).toContain("desktop session");
  expect(run.version).toBe("old");
  expect(run.calls).toEqual([]);
});

it("ships the same swap in both install scripts", () => {
  for (const script of ["scripts/update-mtalk-mac.sh", "scripts/mtalk/install-mac-release.sh"]) {
    expect(NodeFS.readFileSync(NodePath.join(REPO_ROOT, script), "utf8")).toContain(
      APP_SWAP_SCRIPT,
    );
  }
});
