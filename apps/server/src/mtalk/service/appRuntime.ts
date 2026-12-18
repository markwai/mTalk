import { renderPosixCliShim } from "@t3tools/shared/cliShim";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { CLI_NAME } from "@t3tools/shared/productIdentity";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  pinnedRuntimePaths,
  PinnedRuntimeInstallError,
  type PinnedRuntimePaths,
} from "../../cloud/pinnedRuntime.ts";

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
      step: "locating Velo.app",
      reason: `Run \`${CLI_NAME} service install\` from the \`${CLI_NAME}\` command Velo.app installs.`,
    });
  }
  const runtime = pinnedRuntimePaths(path, input.baseDir, input.version, platform);
  const shim = renderPosixCliShim({
    executable: execPath,
    entry,
    shimPath: path.join(input.baseDir, "bin", CLI_NAME),
    t3Home: input.baseDir,
    movedMessage: `Velo.app is missing. Reinstall Velo, then run ${CLI_NAME} service install.`,
    throttleSeconds: 60,
  });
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
      const candidateEntry = yield* fs.makeTempFileScoped({
        directory: runtime.versionDir,
        prefix: ".app-runtime-",
      });
      yield* fs.writeFileString(candidateEntry, shim);
      yield* fs.chmod(candidateEntry, 0o755);
      yield* (yield* fs.open(candidateEntry, { flag: "r+" })).sync;
      // Validate the new bundle through a temporary launcher before changing the live entry or sentinel.
      yield* input.validate({
        ...runtime,
        entryPath: candidateEntry,
      });
      const candidateSentinel = yield* fs.makeTempFileScoped({
        directory: runtime.versionDir,
        prefix: ".app-runtime-",
      });
      yield* fs.writeFileString(candidateSentinel, `${input.version}\n`);
      yield* fs.chmod(candidateSentinel, 0o600);
      yield* (yield* fs.open(candidateSentinel, { flag: "r+" })).sync;
      yield* fs.rename(candidateEntry, runtime.entryPath);
      yield* fs.rename(candidateSentinel, runtime.sentinelPath);
    }),
  ).pipe(
    Effect.mapError((cause) =>
      cause._tag === "PinnedRuntimeInstallError"
        ? cause
        : new PinnedRuntimeInstallError({ step: "installing the Velo app runtime", cause }),
    ),
  );
  return true;
});
