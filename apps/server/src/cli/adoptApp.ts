// oxlint-disable-next-line effecttsgo/node-builtin-import -- Adoption is a tiny file-only bridge operation.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Bundle and pointer paths are local files.
import * as NodePath from "node:path";

import { isOwnCliShim, renderPosixCliShim } from "@t3tools/shared/cliShim";
import { LEGACY_CLI_NAME } from "@t3tools/shared/legacyIdentity";
import { CLI_NAME } from "@t3tools/shared/productIdentity";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import { BOOT_SERVICE_PLIST_FILE } from "../cloud/bootService.ts";
import { serviceUnitBaseDirOf } from "../cloud/serviceProtocol.ts";
import * as ProcessRunner from "../processRunner.ts";
import { BUILD_MIGRATION_HEAD } from "../persistence/Migrations.ts";

const SERVER_ENTRY = "apps/server/dist/bin.mjs";

export class AdoptAppError extends Schema.TaggedError<AdoptAppError>()("AdoptAppError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason;
  }
}

export interface AdoptAppFilesInput {
  readonly baseDir: string;
  readonly appPath: string;
  readonly executablePath: string;
  readonly entryPath: string;
  readonly version: string;
  readonly serviceInstalled: boolean;
}

const writeAtomically = (path: string, content: string, mode: number) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  const tempDir = NodeFS.mkdtempSync(`${path}.${process.pid}-`);
  const temp = NodePath.join(tempDir, "content");
  try {
    NodeFS.writeFileSync(temp, content, { mode });
    NodeFS.chmodSync(temp, mode);
    NodeFS.renameSync(temp, path);
  } finally {
    try {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // The rename completed, or the temporary file was never created.
    }
  }
};

/**
 * Repoint the app-owned CLI launchers without touching an unrecognised command. A home that only
 * has the command under its former name also gets the current one, so both keep working.
 */
export const adoptAppFiles = (input: AdoptAppFilesInput): void => {
  const binDir = NodePath.join(input.baseDir, "bin");
  const currentPath = NodePath.join(binDir, CLI_NAME);
  const legacyPath = NodePath.join(binDir, LEGACY_CLI_NAME);
  const read = (path: string) =>
    NodeFS.existsSync(path) ? NodeFS.readFileSync(path, "utf8") : undefined;
  const write = (shimPath: string, existing: string | undefined) => {
    const content = renderPosixCliShim({
      executable: input.executablePath,
      entry: input.entryPath,
      shimPath,
      t3Home: input.baseDir,
    });
    if (content !== existing) writeAtomically(shimPath, content, 0o755);
  };
  const current = read(currentPath);
  const legacy = read(legacyPath);
  const legacyOwned = legacy !== undefined && isOwnCliShim(legacy);
  if (current === undefined ? legacyOwned : isOwnCliShim(current)) write(currentPath, current);
  if (legacyOwned) write(legacyPath, legacy);
};

const appLocation = (executablePath: string, entryPath: string) => {
  const appPath = /^(.*\.app)\/Contents\/MacOS\/[^/]+$/u.exec(executablePath)?.[1];
  if (
    appPath === undefined ||
    entryPath !== `${appPath}/Contents/Resources/app.asar/${SERVER_ENTRY}`
  ) {
    throw new AdoptAppError({ reason: "The adopt command must run from a packaged Velo app." });
  }
  return appPath;
};

const rejectUnsafeHome = (baseDir: string, homeDir: string) => {
  const resolved = NodePath.resolve(baseDir);
  if (NodePath.basename(resolved) === ".t3" || resolved === NodePath.resolve(homeDir, ".t3")) {
    throw new AdoptAppError({ reason: "Refusing to adopt the protected legacy home." });
  }
};

const unitPathFor = (homeDir: string) =>
  NodePath.join(homeDir, "Library", "LaunchAgents", BOOT_SERVICE_PLIST_FILE);

export const adoptApp = Effect.fn("cli.adopt_app.run")(function* (baseDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const executablePath = yield* HostProcess.ExecutablePath;
  const args = yield* HostProcess.Arguments;
  const platform = yield* HostProcess.Platform;
  const homeDir = yield* HostProcess.HomeDirectory;
  const runner = yield* ProcessRunner.ProcessRunner;
  if (platform !== "darwin") return;
  const entryPath = args[1];
  if (entryPath === undefined) {
    return yield* new AdoptAppError({ reason: "The adopt command is missing its app entry path." });
  }
  rejectUnsafeHome(baseDir, homeDir);
  const appPath = appLocation(executablePath, entryPath);
  const unitPath = unitPathFor(homeDir);
  const unitExists = yield* fs.exists(unitPath);
  if (unitExists) {
    const unit = yield* fs.readFileString(unitPath);
    const installedBaseDir = serviceUnitBaseDirOf(unit);
    if (
      installedBaseDir !== undefined &&
      NodePath.resolve(installedBaseDir) !== NodePath.resolve(baseDir)
    ) {
      return yield* new AdoptAppError({
        reason: `The service plist belongs to another home, not ${baseDir}.`,
      });
    }
  }

  // Validate the bundle directly before service installation can rewrite any runtime marker.
  const versionCheck = yield* runner
    .run({
      command: executablePath,
      args: [entryPath, "--version"],
      env: { FORCE_COLOR: "0", NO_COLOR: "1" },
      timeout: Duration.seconds(30),
    })
    .pipe(Effect.mapError((cause) => new AdoptAppError({ reason: cause.message, cause })));
  const reportedVersion = /\bv?(\S+)\s*$/.exec(versionCheck.stdout)?.[1];
  if (versionCheck.code !== 0 || reportedVersion !== packageJson.version) {
    return yield* new AdoptAppError({
      reason: `The Velo app version check failed. Expected ${packageJson.version}.`,
    });
  }

  if (unitExists) {
    const service = yield* BootService.BootService;
    yield* service
      .install({ start: false })
      .pipe(Effect.mapError((cause) => new AdoptAppError({ reason: cause.message, cause })));
  }
  adoptAppFiles({
    baseDir,
    appPath,
    executablePath,
    entryPath,
    version: packageJson.version,
    serviceInstalled: unitExists,
  });
  yield* Console.log(`Adopted ${appPath} for ${baseDir}.`);
});

const baseDirFlag = Flag.String("base-dir").pipe(
  Flag.withDescription("The Velo home whose launchers should be adopted."),
);

export const adoptAppCommand = Command.make("__adopt-app", {
  baseDir: baseDirFlag,
  printMigrationLevel: Flag.Boolean("print-migration-level").pipe(Flag.withDefault(false)),
}).pipe(
  Command.unlisted,
  Command.withHandler(({ baseDir, printMigrationLevel }) =>
    printMigrationLevel
      ? Console.log(String(BUILD_MIGRATION_HEAD)).pipe(Effect.asVoid)
      : adoptApp(baseDir).pipe(
          Effect.provide(
            BootService.layer({
              baseDir,
              logsDir: NodePath.join(baseDir, "userdata", "logs"),
              cliVersion: packageJson.version,
            }).pipe(Layer.provideMerge(ProcessRunner.layer)),
          ),
        ),
  ),
);
