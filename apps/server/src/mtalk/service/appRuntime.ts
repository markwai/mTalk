import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  pinnedRuntimePaths,
  PinnedRuntimeInstallError,
  type PinnedRuntimePaths,
} from "../../cloud/pinnedRuntime.ts";

const quote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

export const ensureAppRuntime = Effect.fn("mtalk.service.ensureAppRuntime")(function* (input: {
  readonly baseDir: string;
  readonly version: string;
  readonly validate: (
    runtime: PinnedRuntimePaths,
  ) => Effect.Effect<void, PinnedRuntimeInstallError>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const execPath = yield* HostProcess.ExecutablePath;
  const args = yield* HostProcess.Arguments;
  const platform = yield* HostProcess.Platform;
  const app = /^(.*\.app)\/Contents\/MacOS\/[^/]+$/.exec(execPath)?.[1];
  const entry = args[1];
  if (!app || entry !== `${app}/Contents/Resources/app.asar/apps/server/dist/bin.mjs`) {
    return yield* new PinnedRuntimeInstallError({
      step: "locating mTalk.app",
      reason: "Run `mtalk service install` from the `mtalk` command mTalk.app installs.",
    });
  }
  const runtime = pinnedRuntimePaths(path, input.baseDir, input.version, platform);
  const shim = [
    "#!/bin/sh",
    `app=${quote(execPath)}`,
    'if [ ! -x "$app" ]; then',
    `  printf '%s\n' "mTalk.app not found at $app; reopen mTalk or rerun mtalk service install." >&2`,
    // launchd KeepAlive is unconditional; throttle a missing bundle instead of hot-looping.
    "  sleep 60",
    "  exit 127",
    "fi",
    "export ELECTRON_RUN_AS_NODE=1",
    `export T3CODE_CLI_PATH=${quote(path.join(input.baseDir, "bin", "mtalk"))}`,
    `exec "$app" ${quote(entry)} "$@"`,
    "",
  ].join("\n");
  const previous = yield* fs.readFileString(runtime.entryPath).pipe(Effect.option);
  const sentinel = yield* fs.readFileString(runtime.sentinelPath).pipe(Effect.option);
  if (
    Option.getOrUndefined(previous) === shim &&
    Option.getOrUndefined(sentinel) === `${input.version}\n`
  )
    return false;
  yield* Effect.scoped(
    Effect.gen(function* () {
      yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
      const write = Effect.fn("appRuntime.write")(function* (
        destination: string,
        content: string,
        mode: number,
      ) {
        const temp = yield* fs.makeTempFileScoped({
          directory: runtime.versionDir,
          prefix: ".app-runtime-",
        });
        yield* fs.writeFileString(temp, content);
        yield* fs.chmod(temp, mode);
        yield* (yield* fs.open(temp, { flag: "r+" })).sync;
        yield* fs.rename(temp, destination);
      });
      yield* fs.remove(runtime.sentinelPath, { force: true });
      yield* write(runtime.entryPath, shim, 0o755);
      yield* input.validate(runtime);
      yield* write(runtime.sentinelPath, `${input.version}\n`, 0o600);
    }),
  ).pipe(
    Effect.mapError((cause) =>
      cause._tag === "PinnedRuntimeInstallError"
        ? cause
        : new PinnedRuntimeInstallError({ step: "installing the mTalk app runtime", cause }),
    ),
  );
  return true;
});
