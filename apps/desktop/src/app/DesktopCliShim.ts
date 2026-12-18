import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import {
  CLI_SHIM_MARKER,
  isOwnCliShim,
  posixShimHomeLines,
  renderPosixCliShim,
} from "@t3tools/shared/cliShim";
import { LEGACY_CLI_NAME, LEGACY_LAUNCHD_LABEL } from "@t3tools/shared/legacyIdentity";
import { CLI_NAME, LAUNCHD_LABEL } from "@t3tools/shared/productIdentity";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";
import * as DesktopOverlay from "../mtalk/DesktopOverlay.ts";

// AppImage mounts change each run; the launcher must mount the image itself.
const { logInfo, logWarning } = makeComponentLogger("desktop-cli-shim");

export const MARKER = CLI_SHIM_MARKER;

const SERVER_ENTRY = "apps/server/dist/bin.mjs";

const shellWord = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
/** cmd.exe expands `%` even inside quotes; Windows paths cannot contain `"`. */
const cmdText = (value: string) => value.replaceAll("%", "%%");
const cmdWord = (value: string) => `"${cmdText(value)}"`;

const MOVED = "Velo has moved or been removed. Open the app once to update this command.";

export type CliShimTarget =
  | { readonly kind: "appimage"; readonly appImage: string; readonly executableName: string }
  | {
      readonly kind: "direct";
      readonly executable: string;
      readonly entry: string;
      readonly overlay?: {
        readonly shellBuildId: string;
        readonly asarRoot: string;
        readonly hookPath: string;
      };
    }
  | { readonly kind: "windows"; readonly executable: string; readonly entry: string };

/** Embed this install's home and executable path so `sudo`, which clears the environment, uses the same install. */
export const renderCliShim = (input: {
  readonly target: CliShimTarget;
  readonly shimPath: string;
  readonly t3Home: string;
}) => {
  const { target } = input;
  if (target.kind === "windows") {
    const utf8 = [target.executable, target.entry, input.shimPath, input.t3Home].some((value) =>
      [...value].some((character) => character.codePointAt(0)! > 0x7f),
    );
    const restore = utf8 ? ["chcp %t3_codepage% >nul"] : [];
    return [
      "@echo off",
      `rem ${MARKER}`,
      // Delayed expansion would rewrite `!name!` in paths and arguments.
      "setlocal EnableExtensions DisableDelayedExpansion",
      // Ctrl-C skips codepage restoration, so switch to UTF-8 only for non-ASCII install paths.
      ...(utf8
        ? [
            `for /f "tokens=2 delims=:." %%c in ('chcp') do set "t3_codepage=%%c"`,
            "chcp 65001 >nul",
          ]
        : []),
      `set "T3CODE_CLI_PATH=${cmdText(input.shimPath)}"`,
      // Upstream's own data folder is never this app's.
      'if /i "%T3CODE_HOME%"=="%USERPROFILE%\\.t3" set "T3CODE_HOME="',
      'if /i "%T3CODE_HOME%"=="%USERPROFILE%\\.t3\\" set "T3CODE_HOME="',
      `if not defined VELO_HOME if defined MTALK_HOME set "VELO_HOME=%MTALK_HOME%"`,
      `if not defined VELO_HOME if defined T3CODE_HOME set "VELO_HOME=%T3CODE_HOME%"`,
      `if not defined VELO_HOME set "VELO_HOME=${cmdText(input.t3Home)}"`,
      'set "MTALK_HOME=%VELO_HOME%"',
      'set "T3CODE_HOME=%VELO_HOME%"',
      'set "ELECTRON_RUN_AS_NODE=1"',
      // Electron's Windows executable starts without stdin; this tells the CLI to reopen the console.
      'set "T3CODE_DESKTOP_CLI_LAUNCHER=1"',
      // A goto, not a parenthesized block: "Program Files (x86)" would close the block early.
      `if exist ${cmdWord(target.executable)} goto run`,
      ...restore,
      `echo ${MOVED} 1>&2`,
      "exit /b 127",
      ":run",
      `${cmdWord(target.executable)} ${cmdWord(target.entry)} %*`,
      'set "t3_exit=%ERRORLEVEL%"',
      ...restore,
      "exit /b %t3_exit%",
      "",
    ].join("\r\n");
  }
  const header = [
    "#!/bin/sh",
    `# ${MARKER}`,
    `export T3CODE_CLI_PATH=${shellWord(input.shimPath)}`,
    ...posixShimHomeLines(input.t3Home),
    "export ELECTRON_RUN_AS_NODE=1",
    `app=${shellWord(target.kind === "appimage" ? target.appImage : target.executable)}`,
    'if [ ! -x "$app" ]; then',
    `  echo ${shellWord(MOVED)} >&2`,
    "  exit 127",
    "fi",
  ];
  if (target.kind === "direct") {
    if (target.overlay) {
      return [
        ...header,
        `_ov_use=1`,
        `_ov_home_real="$(cd "$T3CODE_HOME" 2>/dev/null && pwd -P || printf '%s' "$T3CODE_HOME")"`,
        // A launch agent left under the former label still owns its home until it is re-registered.
        `for _ov_label in ${LAUNCHD_LABEL} ${LEGACY_LAUNCHD_LABEL}; do`,
        `  _ov_plist="$HOME/Library/LaunchAgents/$_ov_label.plist"`,
        `  [ -f "$_ov_plist" ] || continue`,
        `  if grep -Fq "<string>$T3CODE_HOME</string>" "$_ov_plist" 2>/dev/null || grep -Fq "<string>$_ov_home_real</string>" "$_ov_plist" 2>/dev/null; then`,
        `    _ov_use=0`,
        `  fi`,
        `done`,
        `if [ "$_ov_use" = "1" ]; then`,
        `  for _ov_arg in "$@"; do`,
        `    case "$_ov_arg" in`,
        `      service|__overlay-db) _ov_use=0; break ;;`,
        `    esac`,
        `  done`,
        `fi`,
        `if [ "$_ov_use" = "1" ]; then`,
        `  _ov_stamp="$(dirname ${shellWord(target.overlay.asarRoot)})/mtalk-build-info.json"`,
        `  _ov_link="$T3CODE_HOME/overlays/${target.overlay.shellBuildId}/current"`,
        `  if [ -f "$_ov_stamp" ] && grep -Eq '"shellBuildId"[[:space:]]*:[[:space:]]*"${target.overlay.shellBuildId}"' "$_ov_stamp" 2>/dev/null && [ -f "$_ov_link/bin.mjs" ] && [ -f "$_ov_link/overlay-meta.json" ]; then`,
        `    _ov_dir="$(cd "$_ov_link" 2>/dev/null && pwd -P)"`,
        `    if [ -n "$_ov_dir" ] && [ -f "$_ov_dir/bin.mjs" ]; then`,
        `      export MTALK_PACKAGED_ASAR_ROOT=${shellWord(target.overlay.asarRoot)}`,
        `      export MTALK_OVERLAY_ROOT="$_ov_dir"`,
        `      export MTALK_OVERLAY_BUILD_INFO="$_ov_dir/overlay-meta.json"`,
        `      export MTALK_SHELL_BUILD_ID=${shellWord(target.overlay.shellBuildId)}`,
        `      exec "$app" --require ${shellWord(target.overlay.hookPath)} "$_ov_dir/bin.mjs" "$@"`,
        `    fi`,
        `  fi`,
        `fi`,
        `exec "$app" ${shellWord(target.entry)} "$@"`,
        "",
      ].join("\n");
    }
    return renderPosixCliShim({
      executable: target.executable,
      entry: target.entry,
      shimPath: input.shimPath,
      t3Home: input.t3Home,
      movedMessage: MOVED,
    });
  }
  const run = (root: string) =>
    `"${root}/${target.executableName}" "${root}/resources/app.asar/${SERVER_ENTRY}" "$@"`;
  return [
    ...header,
    // Extract-and-run would make the runtime start the app instead of mounting it.
    "unset APPIMAGE_EXTRACT_AND_RUN",
    // Its own session keeps a group signal (Ctrl-C, SSH hangup) from unmounting it under the
    // running server, and ignoring TERM survives a stop sent to every process (systemd's default).
    // Without setsid the extract fallback runs.
    "work=$(mktemp -d) || exit 1",
    "trap '' TERM",
    'setsid "$app" --appimage-mount >"$work/mount" 2>/dev/null &',
    "mounter=$!",
    "mount=",
    // It unmounts itself on TERM, which it now ignores, so the trap unmounts it. Lazily, like the
    // runtime: the server's own children may still be exiting. Wrappers such as AppImageLauncher's
    // binfmt-bypass run the runtime as a child in the session, and a caller that ignores HUP passes
    // that on, so HUP goes to the whole group and KILL follows when it is not enough.
    "cleanup() {",
    "  trap '' INT TERM HUP",
    '  if [ -n "$mounter" ]; then',
    '    [ -z "$mount" ] || fusermount3 -uz "$mount" 2>/dev/null || fusermount -uz "$mount" 2>/dev/null',
    '    kill -HUP -"$mounter" 2>/dev/null',
    "    i=0",
    '    while [ "$i" -lt 20 ] && kill -0 -"$mounter" 2>/dev/null; do',
    '      [ "$i" -ne 6 ] || kill -KILL -"$mounter" 2>/dev/null',
    "      sleep 0.05",
    "      i=$((i + 1))",
    "    done",
    // A killed runtime cannot remove its mount point; rmdir leaves it if anything is still in it.
    '    [ -z "$mount" ] || rmdir "$mount" 2>/dev/null',
    "  fi",
    '  rm -rf "$work"',
    "}",
    "trap cleanup EXIT",
    "trap 'exit 130' INT TERM HUP",
    'while kill -0 "$mounter" 2>/dev/null; do',
    '  mount=$(head -n 1 "$work/mount")',
    '  [ -d "$mount" ] && break',
    "  mount=",
    "  sleep 0.05",
    "done",
    // Without FUSE the runtime cannot mount (it prints why and exits); extracting the image still works.
    'if [ -z "$mount" ]; then',
    '  wait "$mounter" 2>/dev/null',
    "  mounter=",
    '  (cd "$work" && "$app" --appimage-extract >/dev/null) || { echo "Could not open $app." >&2; exit 1; }',
    '  mount="$work/squashfs-root"',
    "fi",
    // The runtime sets this when it launches the app; the CLI skips its path-keyed compile cache on it.
    'export APPIMAGE="$app"',
    // The shell must outlive the CLI to unmount, so it forwards TERM and HUP; the terminal sends
    // Ctrl-C to the CLI directly. A background child would read /dev/null, so pass stdin on fd 9.
    // With stdin closed, `exec 9<&0` would end the shell; `command` makes it a normal error.
    // Forwarding starts before the CLI does: a signal in between must not unmount under it.
    "{ command exec 9<&0; } 2>/dev/null || exec 9</dev/null",
    "cli= pending=",
    `trap 'if [ -n "$cli" ]; then kill -TERM "$cli" 2>/dev/null; else pending=TERM; fi' TERM`,
    `trap 'if [ -n "$cli" ]; then kill -HUP "$cli" 2>/dev/null; else pending=HUP; fi' HUP`,
    "trap '' INT",
    `${run("$mount")} <&9 9<&- &`,
    "cli=$!",
    '[ -z "$pending" ] || kill -"$pending" "$cli" 2>/dev/null',
    "exec 9<&-",
    "status=0",
    'wait "$cli" || status=$?',
    // A trapped signal interrupts wait; wait again for the CLI's own exit status.
    'while kill -0 "$cli" 2>/dev/null; do',
    "  status=0",
    '  wait "$cli" || status=$?',
    "done",
    'exit "$status"',
    "",
  ].join("\n");
};

const launcherNamed =
  (name: string) => (environment: DesktopEnvironment.DesktopEnvironment["Service"]) =>
    environment.path.join(
      environment.baseDir,
      "bin",
      environment.platform === "win32" ? `${name}.cmd` : name,
    );

export const launcherPath = launcherNamed(CLI_NAME);
/** The command's former name. It is refreshed where an older build left it, never created. */
export const legacyLauncherPath = launcherNamed(LEGACY_CLI_NAME);

export const install = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const desktopOverlay = yield* DesktopOverlay.DesktopOverlay;
  if (!environment.isPackaged) return Option.none<string>();
  const fs = yield* FileSystem.FileSystem;
  const path = environment.path;
  const windows = environment.platform === "win32";
  const shimPath = launcherPath(environment);
  const entry = path.join(environment.serverRoot, SERVER_ENTRY);
  const directOverlay =
    environment.platform === "darwin" && desktopOverlay.shellBuildId
      ? {
          shellBuildId: desktopOverlay.shellBuildId,
          asarRoot: environment.serverRoot,
          hookPath: environment.overlayHookPath,
        }
      : undefined;
  const target: CliShimTarget = windows
    ? { kind: "windows", executable: process.execPath, entry }
    : Option.match(environment.appImagePath, {
        onSome: (appImage) => ({
          kind: "appimage" as const,
          appImage,
          executableName: path.basename(process.execPath),
        }),
        onNone: () => ({
          kind: "direct" as const,
          executable: process.execPath,
          entry,
          ...(directOverlay ? { overlay: directOverlay } : {}),
        }),
      });
  const write = Effect.fn("desktop.cliShim.write")(function* (
    shimPath: string,
    existing: Option.Option<string>,
  ) {
    const content = renderCliShim({ target, shimPath, t3Home: environment.baseDir });
    if (Option.getOrUndefined(existing) === content) return;
    yield* fs.makeDirectory(path.dirname(shimPath), { recursive: true });
    // Unique per call: backend startup and the first-launch command install can race here.
    const staging = `${shimPath}.${process.pid}.${yield* Random.nextIntBetween(0, 0xffffff)}.tmp`;
    yield* fs.writeFileString(staging, content, { mode: 0o755 });
    yield* fs.rename(staging, shimPath);
    yield* logInfo("installed t3 launcher", { shimPath });
  });

  return yield* Effect.gen(function* () {
    const existing = yield* fs.readFileString(shimPath).pipe(Effect.option);
    if (Option.isSome(existing) && !isOwnCliShim(existing.value)) {
      yield* logWarning("leaving a t3 launcher the app did not write", { shimPath });
      return Option.none<string>();
    }
    yield* write(shimPath, existing);
    // Scripts and links made before the rename still call the old name, so keep it pointing here.
    const legacyPath = legacyLauncherPath(environment);
    const legacy = yield* fs.readFileString(legacyPath).pipe(Effect.option);
    if (Option.isSome(legacy) && isOwnCliShim(legacy.value)) {
      yield* write(legacyPath, legacy).pipe(
        Effect.catchCause((cause) =>
          logWarning("could not refresh the former launcher", {
            legacyPath,
            cause: Cause.pretty(cause),
          }),
        ),
      );
    }
    return Option.some(shimPath);
  }).pipe(
    Effect.catchCause((cause) =>
      logWarning("could not install t3 launcher", { shimPath, cause: Cause.pretty(cause) }).pipe(
        Effect.as(Option.none<string>()),
      ),
    ),
    Effect.withSpan("desktop.cliShim.install"),
  );
});
