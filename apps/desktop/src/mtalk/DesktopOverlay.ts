// oxlint-disable effecttsgo/node-builtin-import -- Desktop overlay supervisor coordinates local symlinks, fs.watch, and bundled CLI helpers.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  computeShellBuildId,
  MTALK_OVERLAY_BUILD_INFO_ENV,
  MTALK_OVERLAY_META_FILE,
  MTALK_OVERLAY_PACKAGED_ASAR_ENV,
  MTALK_OVERLAY_ROOT_DIRNAME,
  MTALK_OVERLAY_ROOT_ENV,
  MTALK_OVERLAY_SHELL_BUILD_ID_ENV,
  MTALK_OVERLAY_SUPERVISED_ENV,
  MTALK_OVERLAY_TRIAL_DIR_ENV,
  MTALK_OVERLAY_TRIAL_ID_ENV,
  overlayCurrentLinkPath,
  overlayFailedPath,
  overlayGenerationDir,
  overlayRequestPath,
  overlayShellRoot,
  overlayStatusPath,
  overlayTrialPath,
  overlayTrialSignalPath,
  overlayTrialSignalsDir,
  readJsonFile,
  readJsonFileSync,
  readShellBuildStampSync,
  resolveActiveOverlaySync,
  swapSymlinkAtomic,
  writeJsonFileAtomic,
  type ActiveOverlayResolution,
  type MtalkOverlayFailedRecord,
  type MtalkOverlayGenerationMeta,
  type MtalkOverlayRequest,
  type MtalkOverlayStatus,
  type MtalkOverlayTrialRecord,
} from "@t3tools/shared/mtalk/overlay";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import type { DesktopBackendInstance } from "../backend/DesktopBackendManager.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

class DesktopOverlayHelperError extends Schema.TaggedError<DesktopOverlayHelperError>()(
  "DesktopOverlayHelperError",
  { message: Schema.String },
) {}

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger("desktop-overlay");

const TRIAL_PREPARED_TIMEOUT_MS = 30 * 60 * 1000;
const TRIAL_POLL_INTERVAL = Duration.millis(150);
const WATCHER_FALLBACK_INTERVAL = Duration.seconds(2);
const INCOMPATIBLE_DATABASE_EXIT_CODE = 76;

export interface OverlayClientSource {
  readonly assetDirectory: string;
}

export interface OverlayLaunchOverride {
  readonly entryPath: string;
  readonly args: ReadonlyArray<string>;
  readonly envPatch: Readonly<Record<string, string | undefined>>;
  readonly suppressRestartOnExit?: boolean;
  readonly onTrialExit?: (exit: {
    readonly reason: string;
    readonly code: Option.Option<number>;
  }) => Effect.Effect<void>;
}

interface ActiveTrialContext {
  readonly trialId: string;
  readonly candidateDir: string;
  readonly signalsDir: string;
  readonly exitDeferred: Deferred.Deferred<{
    readonly reason: string;
    readonly code: Option.Option<number>;
  }>;
}

export interface DesktopOverlayService {
  readonly enabled: boolean;
  readonly shellBuildId: string | null;
  readonly isOverlayActive: () => boolean;
  readonly activeReleaseTag: () => string | null;
  readonly currentClientSource: () => OverlayClientSource | undefined;
  readonly resolveLaunchOverride: (input: {
    readonly bundledEntryPath: string;
    readonly bundledArgs: ReadonlyArray<string>;
  }) => Effect.Effect<OverlayLaunchOverride>;
  readonly reconcileAtBoot: Effect.Effect<void>;
  readonly startWatcher: (backend: DesktopBackendInstance) => Effect.Effect<void>;
  readonly revertToBundled: (options?: {
    readonly backend?: DesktopBackendInstance;
  }) => Effect.Effect<boolean>;
  readonly onChange: (listener: () => void) => Effect.Effect<void>;
}

const noopOverlayService: DesktopOverlayService = {
  enabled: false,
  shellBuildId: null,
  isOverlayActive: () => false,
  activeReleaseTag: () => null,
  currentClientSource: () => undefined,
  resolveLaunchOverride: ({ bundledEntryPath, bundledArgs }) =>
    Effect.succeed({
      entryPath: bundledEntryPath,
      args: bundledArgs,
      envPatch: {},
    }),
  reconcileAtBoot: Effect.void,
  startWatcher: () => Effect.void,
  revertToBundled: () => Effect.succeed(false),
  onChange: () => Effect.void,
};

export class DesktopOverlay extends Context.Reference<DesktopOverlayService>(
  "@t3tools/desktop/mtalk/DesktopOverlay",
  {
    defaultValue: () => noopOverlayService,
  },
) {}

export interface BundledDbRunner {
  readonly run: (
    action: "blocker" | "backup" | "restore" | "discard" | "pending",
    trialId?: string,
  ) => Promise<Record<string, unknown>>;
}

function makeBundledDbRunner(input: {
  readonly executablePath: string;
  readonly bundledEntryPath: string;
  readonly baseDir: string;
  readonly shellBuildId: string;
}): BundledDbRunner {
  return {
    run: async (action, trialId) => {
      const args = [
        input.bundledEntryPath,
        "__overlay-db",
        "--action",
        action,
        "--base-dir",
        input.baseDir,
        "--shell-build-id",
        input.shellBuildId,
        ...(trialId ? ["--trial-id", trialId] : []),
      ];
      const { stdout } = await execFileAsync(input.executablePath, args, {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          T3CODE_HOME: input.baseDir,
        },
        maxBuffer: 4 * 1024 * 1024,
        timeout: 5 * 60 * 1000,
      });
      const lines = stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith("{"));
      const last = lines.at(-1);
      if (!last) {
        throw new Error(`__overlay-db ${action} returned no JSON output.`);
      }
      return JSON.parse(last) as Record<string, unknown>;
    },
  };
}

async function recordFailedGeneration(
  baseDir: string,
  shellBuildId: string,
  generationId: string,
  reason: string,
  failedAt: string,
): Promise<void> {
  const path = overlayFailedPath(baseDir, shellBuildId);
  const existing = (await readJsonFile<MtalkOverlayFailedRecord>(path)) ?? {
    schemaVersion: 1 as const,
    failed: {},
  };
  await writeJsonFileAtomic(path, {
    schemaVersion: 1 as const,
    failed: {
      ...existing.failed,
      [generationId]: { reason, failedAt },
    },
  });
}

async function pruneOldOverlays(input: {
  readonly baseDir: string;
  readonly shellBuildId: string;
  readonly keepGenerationIds: ReadonlySet<string>;
}): Promise<void> {
  const overlaysRoot = NodePath.join(input.baseDir, MTALK_OVERLAY_ROOT_DIRNAME);
  if (!NodeFS.existsSync(overlaysRoot)) return;

  // Remove overlay trees belonging to previous shell builds.
  const shellEntries = await NodeFSP.readdir(overlaysRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of shellEntries) {
    if (!entry.isDirectory() || entry.name === input.shellBuildId) continue;
    await NodeFSP.rm(NodePath.join(overlaysRoot, entry.name), {
      recursive: true,
      force: true,
    }).catch(() => undefined);
  }

  // Within the current shell root, keep active + previous generation (at most 2).
  const shellRoot = overlayShellRoot(input.baseDir, input.shellBuildId);
  const entries = await NodeFSP.readdir(shellRoot, { withFileTypes: true }).catch(() => []);
  const genDirs: Array<{
    readonly name: string;
    readonly fullPath: string;
    readonly mtimeMs: number;
  }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("gen-")) continue;
    const genId = entry.name.slice("gen-".length);
    if (input.keepGenerationIds.has(genId)) continue;
    const fullPath = NodePath.join(shellRoot, entry.name);
    const stat = await NodeFSP.stat(fullPath).catch(() => null);
    genDirs.push({ name: entry.name, fullPath, mtimeMs: stat?.mtimeMs ?? 0 });
  }
  genDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const maxExtras = Math.max(0, 2 - input.keepGenerationIds.size);
  for (const stale of genDirs.slice(maxExtras)) {
    await NodeFSP.rm(stale.fullPath, { recursive: true, force: true }).catch(() => undefined);
  }
}

export const makeDesktopOverlayService = Effect.fn("desktop.overlay.make")(function* (options?: {
  readonly dbRunner?: BundledDbRunner;
  readonly onOverlayChanged?: () => void;
}) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const dialog = yield* ElectronDialog.ElectronDialog;

  const isEligible = environment.platform === "darwin" && environment.isPackaged;
  const shellStamp = isEligible ? readShellBuildStampSync(environment.resourcesPath) : null;
  const shellBuildId = shellStamp ? computeShellBuildId(shellStamp) : null;

  if (!isEligible || !shellStamp || !shellBuildId) {
    return noopOverlayService;
  }

  const dbRunner =
    options?.dbRunner ??
    makeBundledDbRunner({
      executablePath: process.execPath,
      bundledEntryPath: environment.backendEntryPath,
      baseDir: environment.baseDir,
      shellBuildId,
    });

  let cachedActive: ActiveOverlayResolution | null = resolveActiveOverlaySync({
    baseDir: environment.baseDir,
    shellStamp,
  });
  const activeTrialRef = yield* Ref.make<ActiveTrialContext | null>(null);
  const revertProbeExitRef = yield* Ref.make<Deferred.Deferred<{
    readonly reason: string;
    readonly code: Option.Option<number>;
  }> | null>(null);
  const boundBackendRef = yield* Ref.make<DesktopBackendInstance | null>(null);
  const reconcileLock = yield* Semaphore.make(1);
  const listeners = new Set<() => void>();
  const notifyOverlayChanged = () => {
    options?.onOverlayChanged?.();
    for (const listener of listeners) listener();
  };

  const refreshCachedActive = () => {
    cachedActive = resolveActiveOverlaySync({
      baseDir: environment.baseDir,
      shellStamp,
    });
    return cachedActive;
  };

  const writeStatus = (status: Omit<MtalkOverlayStatus, "schemaVersion" | "updatedAt">) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        Effect.promise(() =>
          writeJsonFileAtomic(overlayStatusPath(environment.baseDir, shellBuildId), {
            schemaVersion: 1 as const,
            ...status,
            updatedAt: DateTime.formatIso(now),
          }),
        ),
      ),
    );

  const buildOverlayArgs = (entryPath: string, bundledArgs: ReadonlyArray<string>) => {
    const entryIndex = bundledArgs.lastIndexOf(environment.backendEntryPath);
    const prefix = entryIndex >= 0 ? bundledArgs.slice(0, entryIndex) : [];
    const suffix = entryIndex >= 0 ? bundledArgs.slice(entryIndex + 1) : ["--bootstrap-fd", "3"];
    return [...prefix, "--require", environment.overlayHookPath, entryPath, ...suffix];
  };

  const resolveLaunchOverride: DesktopOverlayService["resolveLaunchOverride"] = Effect.fn(
    "desktop.overlay.resolveLaunchOverride",
  )(function* ({ bundledEntryPath, bundledArgs }) {
    const trial = yield* Ref.get(activeTrialRef);
    if (trial) {
      const entryPath = NodePath.join(trial.candidateDir, "bin.mjs");
      const metaPath = NodePath.join(trial.candidateDir, MTALK_OVERLAY_META_FILE);
      return {
        entryPath,
        args: buildOverlayArgs(entryPath, bundledArgs),
        envPatch: {
          [MTALK_OVERLAY_PACKAGED_ASAR_ENV]: environment.serverRoot,
          [MTALK_OVERLAY_ROOT_ENV]: trial.candidateDir,
          [MTALK_OVERLAY_BUILD_INFO_ENV]: metaPath,
          [MTALK_OVERLAY_TRIAL_DIR_ENV]: trial.signalsDir,
          [MTALK_OVERLAY_TRIAL_ID_ENV]: trial.trialId,
          [MTALK_OVERLAY_SHELL_BUILD_ID_ENV]: shellBuildId,
          [MTALK_OVERLAY_SUPERVISED_ENV]: "1",
        },
        suppressRestartOnExit: true,
        onTrialExit: (exit) => Deferred.succeed(trial.exitDeferred, exit).pipe(Effect.asVoid),
      };
    }

    const revertProbe = yield* Ref.get(revertProbeExitRef);
    if (revertProbe) {
      return {
        entryPath: bundledEntryPath,
        args: bundledArgs,
        envPatch: {
          [MTALK_OVERLAY_SHELL_BUILD_ID_ENV]: shellBuildId,
          [MTALK_OVERLAY_SUPERVISED_ENV]: "1",
        },
        suppressRestartOnExit: true,
        onTrialExit: (exit) => Deferred.succeed(revertProbe, exit).pipe(Effect.asVoid),
      };
    }

    const active = refreshCachedActive();
    if (active) {
      return {
        entryPath: active.entryPath,
        args: buildOverlayArgs(active.entryPath, bundledArgs),
        envPatch: {
          [MTALK_OVERLAY_PACKAGED_ASAR_ENV]: environment.serverRoot,
          [MTALK_OVERLAY_ROOT_ENV]: active.generationDir,
          [MTALK_OVERLAY_BUILD_INFO_ENV]: active.metaPath,
          [MTALK_OVERLAY_SHELL_BUILD_ID_ENV]: shellBuildId,
          [MTALK_OVERLAY_SUPERVISED_ENV]: "1",
        },
      };
    }

    return {
      entryPath: bundledEntryPath,
      args: bundledArgs,
      envPatch: {
        [MTALK_OVERLAY_SHELL_BUILD_ID_ENV]: shellBuildId,
        [MTALK_OVERLAY_SUPERVISED_ENV]: "1",
      },
    };
  });

  const reconcileAtBoot = Effect.gen(function* () {
    const trialPath = overlayTrialPath(environment.baseDir, shellBuildId);
    const pendingTrial = yield* Effect.promise(() =>
      readJsonFile<MtalkOverlayTrialRecord>(trialPath),
    );
    const active = refreshCachedActive();

    if (pendingTrial) {
      if (active?.meta.generationId === pendingTrial.candidateId) {
        yield* logInfo("cleaning up already-committed overlay trial at boot", {
          trialId: pendingTrial.trialId,
          candidateId: pendingTrial.candidateId,
        });
        yield* Effect.promise(() =>
          dbRunner.run("discard", pendingTrial.trialId).catch(() => undefined),
        );
        yield* Effect.promise(() => NodeFSP.rm(trialPath, { force: true }).catch(() => undefined));
      } else {
        yield* logWarning("recovering interrupted overlay trial at boot; restoring databases", {
          trialId: pendingTrial.trialId,
          candidateId: pendingTrial.candidateId,
        });
        yield* Effect.promise(() => dbRunner.run("restore", pendingTrial.trialId)).pipe(
          Effect.catchCause((cause) =>
            logWarning("overlay boot database restore failed", {
              trialId: pendingTrial.trialId,
              cause: String(cause),
            }),
          ),
        );
        yield* Effect.promise(() =>
          dbRunner.run("discard", pendingTrial.trialId).catch(() => undefined),
        );
        const failedAt = DateTime.formatIso(yield* DateTime.now);
        yield* Effect.promise(() =>
          recordFailedGeneration(
            environment.baseDir,
            shellBuildId,
            pendingTrial.candidateId,
            "Interrupted during trial startup; restored previous databases at boot.",
            failedAt,
          ),
        );
        yield* writeStatus({
          requestId: pendingTrial.requestId,
          action: "activate",
          state: "rolled-back",
          generationId: pendingTrial.previousId,
          releaseTag: pendingTrial.releaseTag,
          message: "Interrupted overlay trial rolled back at boot.",
        });
        yield* Effect.promise(() => NodeFSP.rm(trialPath, { force: true }).catch(() => undefined));
        yield* Effect.promise(() =>
          NodeFSP.rm(overlayRequestPath(environment.baseDir, shellBuildId), { force: true }).catch(
            () => undefined,
          ),
        );
      }
    }

    const finalActive = refreshCachedActive();
    const keepIds = new Set<string>(finalActive ? [finalActive.meta.generationId] : []);
    yield* Effect.promise(() =>
      pruneOldOverlays({
        baseDir: environment.baseDir,
        shellBuildId,
        keepGenerationIds: keepIds,
      }),
    );
  }).pipe(Effect.withSpan("desktop.overlay.reconcileAtBoot"));

  const runRevert = Effect.fn("desktop.overlay.revertToBundled")(function* (
    backend: DesktopBackendInstance,
    requestId?: string,
  ) {
    const previous = refreshCachedActive();
    if (!previous) {
      if (requestId) {
        yield* writeStatus({
          requestId,
          action: "revert",
          state: "succeeded",
          generationId: null,
          releaseTag: shellStamp.releaseTag,
          message: "Already running bundled app code.",
        });
      }
      return false;
    }

    const linkPath = overlayCurrentLinkPath(environment.baseDir, shellBuildId);
    const previousTarget = yield* Effect.promise(() =>
      NodeFSP.readlink(linkPath).catch(() => previous.generationDir),
    );

    yield* logInfo("reverting to bundled app code", {
      previousReleaseTag: previous.meta.releaseTag,
      previousGenerationId: previous.meta.generationId,
    });

    yield* backend.stop();
    yield* Effect.promise(() => NodeFSP.rm(linkPath, { force: true }).catch(() => undefined));
    refreshCachedActive();

    const exitDeferred = yield* Deferred.make<{
      readonly reason: string;
      readonly code: Option.Option<number>;
    }>();
    yield* Ref.set(revertProbeExitRef, exitDeferred);

    yield* backend.start;

    // Wait briefly to detect immediate exit 76 (database migrated forward by the overlay).
    const probeOutcome = yield* Effect.raceFirst(
      Deferred.await(exitDeferred).pipe(Effect.map((exit) => ({ kind: "exited" as const, exit }))),
      Effect.sleep(Duration.seconds(6)).pipe(Effect.as({ kind: "healthy" as const })),
    );
    yield* Ref.set(revertProbeExitRef, null);

    if (
      probeOutcome.kind === "exited" &&
      Option.getOrUndefined(probeOutcome.exit.code) === INCOMPATIBLE_DATABASE_EXIT_CODE
    ) {
      yield* logWarning("bundled app rejected forward-migrated database; restoring overlay", {
        previousReleaseTag: previous.meta.releaseTag,
      });
      yield* Effect.promise(() => swapSymlinkAtomic(previousTarget, linkPath));
      refreshCachedActive();
      yield* backend.start;
      if (requestId) {
        yield* writeStatus({
          requestId,
          action: "revert",
          state: "failed",
          generationId: previous.meta.generationId,
          releaseTag: previous.meta.releaseTag,
          message:
            "Cannot revert to bundled app code because the database has newer migrations. Restored the overlay.",
        });
      }
      yield* dialog
        .showErrorBox(
          "Could not revert to bundled app code",
          "Your database was migrated by the newer app-code update, so the older bundled server cannot open it. mTalk restored the active update.",
        )
        .pipe(Effect.ignore);
      return false;
    }

    if (probeOutcome.kind === "exited") {
      // Unexpected non-76 exit; clear probe and let normal backend restart handle it.
      yield* backend.start;
    }

    notifyOverlayChanged();
    if (requestId) {
      yield* writeStatus({
        requestId,
        action: "revert",
        state: "succeeded",
        generationId: null,
        releaseTag: shellStamp.releaseTag,
        message: "Reverted to bundled app code.",
      });
    }
    return true;
  });

  const processActivateRequest = Effect.fn("desktop.overlay.processActivate")(function* (
    backend: DesktopBackendInstance,
    request: MtalkOverlayRequest,
  ) {
    const generationId = request.generationId?.trim();
    if (!generationId) {
      yield* writeStatus({
        requestId: request.requestId,
        action: "activate",
        state: "failed",
        generationId: null,
        releaseTag: request.releaseTag ?? null,
        message: "Overlay activation request is missing generationId.",
      });
      return;
    }

    const candidateDirRaw = overlayGenerationDir(environment.baseDir, shellBuildId, generationId);
    const candidateDir = yield* Effect.promise(() =>
      NodeFSP.realpath(candidateDirRaw).catch(() => null),
    );
    const meta = candidateDir
      ? readJsonFileSync<MtalkOverlayGenerationMeta>(
          NodePath.join(candidateDir, MTALK_OVERLAY_META_FILE),
        )
      : null;

    if (
      !candidateDir ||
      !meta ||
      meta.schemaVersion !== 1 ||
      meta.shellBuildId !== shellBuildId ||
      meta.shellCompatHash !== shellStamp.shellCompatHash ||
      meta.nativeRuntimeHash !== shellStamp.nativeRuntimeHash ||
      !NodeFS.existsSync(NodePath.join(candidateDir, "bin.mjs")) ||
      !NodeFS.existsSync(NodePath.join(candidateDir, "client", "index.html"))
    ) {
      yield* writeStatus({
        requestId: request.requestId,
        action: "activate",
        state: "failed",
        generationId,
        releaseTag: request.releaseTag ?? null,
        message: "Staged app-code overlay is missing or incompatible with this mTalk shell.",
      });
      return;
    }

    yield* writeStatus({
      requestId: request.requestId,
      action: "activate",
      state: "running",
      generationId,
      releaseTag: meta.releaseTag,
      message: `Activating app-code overlay ${meta.releaseTag}…`,
    });

    const blockerResult = yield* Effect.tryPromise({
      try: () => dbRunner.run("blocker"),
      catch: (cause) =>
        new DesktopOverlayHelperError({
          message: `Could not check disk space for database backup: ${String(cause)}`,
        }),
    }).pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
    );

    if (!blockerResult.ok) {
      yield* writeStatus({
        requestId: request.requestId,
        action: "activate",
        state: "failed",
        generationId,
        releaseTag: meta.releaseTag,
        message: blockerResult.error.message,
      });
      return;
    }
    const blockerMessage =
      typeof blockerResult.value.blocker === "string" ? blockerResult.value.blocker : null;
    if (blockerMessage) {
      yield* writeStatus({
        requestId: request.requestId,
        action: "activate",
        state: "failed",
        generationId,
        releaseTag: meta.releaseTag,
        message: blockerMessage,
      });
      return;
    }

    const previous = refreshCachedActive();
    const nowMs = yield* Clock.currentTimeMillis;
    const startedAt = DateTime.formatIso(yield* DateTime.now);
    const trialId = `trial-${nowMs}-${NodeCrypto.randomBytes(4).toString("hex")}`;
    const trialPath = overlayTrialPath(environment.baseDir, shellBuildId);
    const signalsDir = overlayTrialSignalsDir(environment.baseDir, shellBuildId);
    yield* Effect.promise(() => NodeFSP.mkdir(signalsDir, { recursive: true, mode: 0o700 }));

    const trialRecord: MtalkOverlayTrialRecord = {
      schemaVersion: 1,
      trialId,
      requestId: request.requestId,
      candidateId: generationId,
      previousId: previous?.meta.generationId ?? null,
      releaseTag: meta.releaseTag,
      startedAt,
    };
    yield* Effect.promise(() => writeJsonFileAtomic(trialPath, trialRecord));

    yield* logInfo("starting overlay trial", {
      trialId,
      candidateId: generationId,
      releaseTag: meta.releaseTag,
      previousId: previous?.meta.generationId ?? null,
    });

    // Stop the old backend BEFORE snapshotting all four SQLite databases + WAL/SHM.
    yield* backend.stop();

    const backupOutcome = yield* Effect.tryPromise({
      try: () => dbRunner.run("backup", trialId),
      catch: (cause) =>
        new DesktopOverlayHelperError({
          message: `Database snapshot failed: ${String(cause)}`,
        }),
    }).pipe(
      Effect.map(() => ({ ok: true as const })),
      Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
    );

    if (!backupOutcome.ok) {
      yield* logWarning("overlay database snapshot failed; restarting previous backend", {
        trialId,
        error: backupOutcome.error.message,
      });
      yield* Effect.promise(() => NodeFSP.rm(trialPath, { force: true }).catch(() => undefined));
      yield* writeStatus({
        requestId: request.requestId,
        action: "activate",
        state: "failed",
        generationId: previous?.meta.generationId ?? null,
        releaseTag: meta.releaseTag,
        message: backupOutcome.error.message,
      });
      yield* backend.start;
      return;
    }

    const exitDeferred = yield* Deferred.make<{
      readonly reason: string;
      readonly code: Option.Option<number>;
    }>();
    yield* Ref.set(activeTrialRef, {
      trialId,
      candidateDir,
      signalsDir,
      exitDeferred,
    });

    const preparedPath = overlayTrialSignalPath(signalsDir, "prepared", trialId);
    const committedPath = overlayTrialSignalPath(signalsDir, "committed", trialId);
    const abortedPath = overlayTrialSignalPath(signalsDir, "aborted", trialId);

    yield* backend.start;

    const waitPrepared = Effect.gen(function* () {
      const deadline = (yield* Clock.currentTimeMillis) + TRIAL_PREPARED_TIMEOUT_MS;
      while ((yield* Clock.currentTimeMillis) < deadline) {
        if (NodeFS.existsSync(preparedPath)) {
          return { kind: "prepared" as const };
        }
        yield* Effect.sleep(TRIAL_POLL_INTERVAL);
      }
      return { kind: "timeout" as const };
    });

    const outcome = yield* Effect.raceFirst(
      waitPrepared,
      Deferred.await(exitDeferred).pipe(Effect.map((exit) => ({ kind: "exited" as const, exit }))),
    );

    if (outcome.kind === "prepared") {
      // Durably commit the new generation BEFORE releasing the candidate's activation gate.
      const linkPath = overlayCurrentLinkPath(environment.baseDir, shellBuildId);
      const committedAt = DateTime.formatIso(yield* DateTime.now);
      yield* Effect.promise(() => swapSymlinkAtomic(`gen-${generationId}`, linkPath));
      refreshCachedActive();
      yield* Effect.promise(() =>
        writeJsonFileAtomic(committedPath, {
          trialId,
          committedAt,
        }),
      );
      yield* Ref.set(activeTrialRef, null);
      yield* Effect.promise(() => dbRunner.run("discard", trialId).catch(() => undefined));
      yield* Effect.promise(() => NodeFSP.rm(trialPath, { force: true }).catch(() => undefined));
      yield* Effect.promise(() => NodeFSP.rm(preparedPath, { force: true }).catch(() => undefined));
      yield* Effect.promise(() =>
        NodeFSP.rm(committedPath, { force: true }).catch(() => undefined),
      );

      const keepIds = new Set<string>([generationId]);
      if (previous?.meta.generationId) keepIds.add(previous.meta.generationId);
      yield* Effect.promise(() =>
        pruneOldOverlays({
          baseDir: environment.baseDir,
          shellBuildId,
          keepGenerationIds: keepIds,
        }),
      );

      notifyOverlayChanged();
      yield* writeStatus({
        requestId: request.requestId,
        action: "activate",
        state: "succeeded",
        generationId,
        releaseTag: meta.releaseTag,
        message: `Updated app code to ${meta.releaseTag} without restarting mTalk.app.`,
      });
      yield* logInfo("overlay trial committed", {
        trialId,
        candidateId: generationId,
        releaseTag: meta.releaseTag,
      });
      return;
    }

    const failureReason =
      outcome.kind === "timeout"
        ? "Candidate server did not reach prepared state within 30 minutes."
        : `Candidate server exited before activation (${outcome.exit.reason}).`;

    yield* logWarning("overlay trial failed; rolling back databases and restarting previous", {
      trialId,
      candidateId: generationId,
      failureReason,
    });

    const abortedAt = DateTime.formatIso(yield* DateTime.now);
    yield* Effect.promise(() =>
      writeJsonFileAtomic(abortedPath, {
        trialId,
        reason: failureReason,
        abortedAt,
      }).catch(() => undefined),
    );
    yield* Ref.set(activeTrialRef, null);
    yield* backend.stop();

    yield* Effect.promise(() => dbRunner.run("restore", trialId)).pipe(
      Effect.catchCause((cause) =>
        logWarning("overlay rollback database restore failed", {
          trialId,
          cause: String(cause),
        }),
      ),
    );
    yield* Effect.promise(() => dbRunner.run("discard", trialId).catch(() => undefined));
    yield* Effect.promise(() =>
      recordFailedGeneration(
        environment.baseDir,
        shellBuildId,
        generationId,
        failureReason,
        abortedAt,
      ),
    );
    yield* Effect.promise(() => NodeFSP.rm(trialPath, { force: true }).catch(() => undefined));
    yield* Effect.promise(() => NodeFSP.rm(abortedPath, { force: true }).catch(() => undefined));
    yield* writeStatus({
      requestId: request.requestId,
      action: "activate",
      state: "rolled-back",
      generationId: previous?.meta.generationId ?? null,
      releaseTag: meta.releaseTag,
      message: `${failureReason} Rolled back to previous version.`,
    });

    refreshCachedActive();
    yield* backend.start;
  });

  const handlePendingRequest = (backend: DesktopBackendInstance) =>
    reconcileLock.withPermits(1)(
      Effect.gen(function* () {
        const reqPath = overlayRequestPath(environment.baseDir, shellBuildId);
        if (!NodeFS.existsSync(reqPath)) return;
        const request = yield* Effect.promise(() => readJsonFile<MtalkOverlayRequest>(reqPath));
        yield* Effect.promise(() => NodeFSP.rm(reqPath, { force: true }).catch(() => undefined));
        if (!request || request.schemaVersion !== 1) return;

        if (request.action === "revert") {
          yield* runRevert(backend, request.requestId);
        } else {
          yield* processActivateRequest(backend, request);
        }
      }),
    );

  const startWatcher = Effect.fn("desktop.overlay.startWatcher")(function* (
    backend: DesktopBackendInstance,
  ) {
    yield* Ref.set(boundBackendRef, backend);
    const shellRoot = overlayShellRoot(environment.baseDir, shellBuildId);
    yield* Effect.promise(() => NodeFSP.mkdir(shellRoot, { recursive: true, mode: 0o700 }));

    // Process any request staged while Electron was not running.
    yield* handlePendingRequest(backend);

    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    const triggerCheck = () => {
      runFork(
        handlePendingRequest(backend).pipe(
          Effect.catchCause((cause) =>
            logWarning("overlay watcher reconcile failed", { cause: String(cause) }),
          ),
        ),
      );
    };

    const watcher = yield* Effect.sync(() => {
      try {
        const instance = NodeFS.watch(shellRoot, (_event, filename) => {
          if (!filename || filename === "request.json") {
            triggerCheck();
          }
        });
        instance.on("error", () => undefined);
        return instance;
      } catch {
        // Periodic poll below remains active even if fs.watch fails.
        return null;
      }
    });

    return yield* Effect.ensuring(
      Effect.forever(
        Effect.sleep(WATCHER_FALLBACK_INTERVAL).pipe(
          Effect.andThen(
            handlePendingRequest(backend).pipe(
              Effect.catchCause((cause) =>
                logWarning("overlay poll reconcile failed", { cause: String(cause) }),
              ),
            ),
          ),
        ),
      ),
      Effect.sync(() => {
        watcher?.close();
      }),
    );
  });

  const revertToBundled: DesktopOverlayService["revertToBundled"] = (opts) =>
    reconcileLock.withPermits(1)(
      Effect.gen(function* () {
        const backend = opts?.backend ?? (yield* Ref.get(boundBackendRef));
        if (!backend) {
          const linkPath = overlayCurrentLinkPath(environment.baseDir, shellBuildId);
          yield* Effect.promise(() => NodeFSP.rm(linkPath, { force: true }).catch(() => undefined));
          refreshCachedActive();
          notifyOverlayChanged();
          return true;
        }
        return yield* runRevert(backend);
      }),
    );

  return {
    enabled: true,
    shellBuildId,
    isOverlayActive: () => cachedActive !== null,
    activeReleaseTag: () => cachedActive?.meta.releaseTag ?? null,
    currentClientSource: () =>
      cachedActive ? { assetDirectory: cachedActive.clientDir } : undefined,
    resolveLaunchOverride,
    reconcileAtBoot,
    startWatcher,
    revertToBundled,
    onChange: (listener) =>
      Effect.sync(() => {
        listeners.add(listener);
      }),
  } satisfies DesktopOverlayService;
});

export const layer = Layer.effect(DesktopOverlay, makeDesktopOverlayService());
