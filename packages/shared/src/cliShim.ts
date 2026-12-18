import { LEGACY_CLI_SHIM_MARKER } from "./legacyIdentity.ts";

/** Marker shared by the desktop and service-owned launchers. It is an identifier. */
export const CLI_SHIM_MARKER = "Written by Velo: runs the desktop app's bundled velo CLI.";

const shellWord = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

/** Render the direct POSIX launcher used by a packaged desktop app and its launchd runtime. */
export const renderPosixCliShim = (input: {
  readonly executable: string;
  readonly entry: string;
  readonly shimPath: string;
  readonly t3Home: string;
  readonly movedMessage?: string;
  readonly throttleSeconds?: number;
}) => {
  const movedMessage =
    input.movedMessage ??
    "Velo has moved or been removed. Open the app once to update this command.";
  return [
    "#!/bin/sh",
    `# ${CLI_SHIM_MARKER}`,
    `export T3CODE_CLI_PATH=${shellWord(input.shimPath)}`,
    `home=${shellWord(input.t3Home)}`,
    'export VELO_HOME="${VELO_HOME:-${MTALK_HOME:-${T3CODE_HOME:-$home}}}"',
    'export MTALK_HOME="$VELO_HOME"',
    'export T3CODE_HOME="$VELO_HOME"',
    "export ELECTRON_RUN_AS_NODE=1",
    `app=${shellWord(input.executable)}`,
    'if [ ! -x "$app" ]; then',
    `  echo ${shellWord(movedMessage)} >&2`,
    ...(input.throttleSeconds === undefined ? [] : [`  sleep ${input.throttleSeconds}`]),
    "  exit 127",
    "fi",
    `exec "$app" ${shellWord(input.entry)} "$@"`,
    "",
  ].join("\n");
};

/** True for a launcher this app wrote, under its current name or the one it had before the rename. */
export const isOwnCliShim = (content: string) =>
  content.includes(CLI_SHIM_MARKER) || content.includes(LEGACY_CLI_SHIM_MARKER);
