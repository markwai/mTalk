import { LEGACY_CLI_SHIM_MARKER } from "./legacyIdentity.ts";
import { POSIX_CONFIGURED_HOME } from "./productHome.ts";

/** Marker shared by the desktop and service-owned launchers. It is an identifier. */
export const CLI_SHIM_MARKER = "Written by Velo: runs the desktop app's bundled velo CLI.";

const shellWord = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

/**
 * A launcher's data folder: the one the environment names, else the one written in. The
 * environment's wins because a server, launcher or dev runner hands its own home to what it starts
 * (a dev runner through T3CODE_HOME alone), and their commands must reach it. The written-in one
 * covers `sudo`, which clears the environment. Upstream's `~/.t3` never counts.
 */
export const posixShimHomeLines = (t3Home: string): ReadonlyArray<string> => [
  `home=${shellWord(t3Home)}`,
  POSIX_CONFIGURED_HOME,
  "VELO_HOME=$(velo_configured_home)",
  'export VELO_HOME="${VELO_HOME:-$home}"',
  'export MTALK_HOME="$VELO_HOME"',
  'export T3CODE_HOME="$VELO_HOME"',
];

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
    ...posixShimHomeLines(input.t3Home),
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
