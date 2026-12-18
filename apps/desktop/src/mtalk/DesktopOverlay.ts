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
import { msg } from "gt-i18n";
import { PRODUCT_HOME_ENV_NAMES } from "@t3tools/shared/productHome";

import {
  computeShellBuildId,
  hasOverlayDatabaseBackupsSync,
  isLaunchdServiceManagedHome,
  isValidOverlayGenerationId,
  isValidOverlayTrialId,
  MTALK_OVERLAY_BUILD_INFO_ENV,
  MTALK_OVERLAY_META_FILE,
  MTALK_OVERLAY_PACKAGED_ASAR_ENV,
  MTALK_OVERLAY_ROOT_DIRNAME,
  MTALK_OVERLAY_ROOT_ENV,
  MTALK_OVERLAY_SHELL_BUILD_ID_ENV,
  MTALK_OVERLAY_SUPERVISED_ENV,
  MTALK_OVERLAY_SUPERVISOR_PID_ENV,
  MTALK_OVERLAY_TRIAL_DIR_ENV,
  MTALK_OVERLAY_TRIAL_FILE,
  MTALK_OVERLAY_TRIAL_ID_ENV,
  MTALK_TRIAL_DB_FILES,
  overlayBaseGenerationId,
  overlayCurrentLinkPath,
  overlayDbBackupRoot,
  overlayFailedPath,
  overlayGenerationDir,
  overlayRequestPath,
  overlayShellRoot,
  overlayStatusPath,
  overlaySupervisorPath,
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
  type MtalkOverlaySupervisorRecord,
  type MtalkOverlayTrialRecord,
} from "@t3tools/shared/mtalk/overlay";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import type { DesktopBackendInstance } from "../backend/DesktopBackendManager.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { m } from "../i18n/messages.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

class DesktopOverlayHelperError extends Schema.TaggedError<DesktopOverlayHelperError>()(
  "DesktopOverlayHelperError",
  { message: Schema.String },
) {}

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger("desktop-overlay");

const TRIAL_PREPARED_TIMEOUT_MS = 30 * 60 * 1000;
const TRIAL_ACK_TIMEOUT_MS = 30 * 1000;
const TRIAL_POLL_INTERVAL = Duration.millis(150);
const WATCHER_FALLBACK_INTERVAL = Duration.seconds(2);
const REVERT_READY_TIMEOUT = Duration.seconds(30);
const INCOMPATIBLE_DATABASE_EXIT_CODE = 76;
const RECENT_GENERATION_PRUNE_GRACE_MS = 10 * 60 * 1000;
const CLAIMED_REQUEST_PREFIX = "request.claimed-";

export interface OverlayClientSource {
  readonly assetDirectory: string;
}

export interface OverlayLaunchOverride {
  readonly entryPath: string;
  readonly args: ReadonlyArray<string>;
  readonly envPatch: Readonly<Record<string, string | undefined>>;
  readonly claimTrialExit?: (exit: {
    readonly reason: string;
    readonly code: Option.Option<number>;
  }) => Effect.Effect<boolean>;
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
  readonly setServiceAttached: (attached: boolean) => void;
  readonly resolveLaunchOverride: (input: {
    readonly bundledEntryPath: string;
    readonly bundledArgs: ReadonlyArray<string>;
  }) => Effect.Effect<OverlayLaunchOverride>;
  /** Returns false if boot recovery failed and the backend must stay stopped to protect databases. */
  readonly reconcileAtBoot: Effect.Effect<boolean>;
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
  setServiceAttached: () => undefined,
  resolveLaunchOverride: ({ bundledEntryPath, bundledArgs }) =>
    Effect.succeed({
      entryPath: bundledEntryPath,
      args: bundledArgs,
      envPatch: {},
    }),
  reconcileAtBoot: Effect.succeed(true),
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
    action: "blocker" | "backup" | "restore" | "discard" | "pending" | "prune",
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
          // Every name, so an inherited one that outranks T3CODE_HOME cannot point it elsewhere.
          ...Object.fromEntries(PRODUCT_HOME_ENV_NAMES.map((name) => [name, input.baseDir])),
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

function tryFs<A>(label: string, fn: () => Promise<A>) {
  return Effect.tryPromise({
    try: fn,
    catch: (cause) =>
      new DesktopOverlayHelperError({
        message: `${label}: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });
}

async function recordFailedGeneration(
  baseDir: string,
  shellBuildId: string,
  generationIds: ReadonlyArray<string>,
  reason: string,
  failedAt: string,
): Promise<void> {
  const path = overlayFailedPath(baseDir, shellBuildId);
  const existing = (await readJsonFile<MtalkOverlayFailedRecord>(path)) ?? {
    schemaVersion: 1 as const,
    failed: {},
  };
  const updates: Record<string, { readonly reason: string; readonly failedAt: string }> = {
    ...existing.failed,
  };
  for (const id of generationIds) {
    if (id) {
      updates[id] = { reason, failedAt };
    }
  }
  await writeJsonFileAtomic(path, {
    schemaVersion: 1 as const,
    failed: updates,
  });
}

async function pruneOldOverlays(input: {
  readonly baseDir: string;
  readonly shellBuildId: string;
  readonly keepGenerationIds: ReadonlySet<string>;
  readonly nowMs: number;
}): Promise<void> {
  const overlaysRoot = NodePath.join(input.baseDir, MTALK_OVERLAY_ROOT_DIRNAME);
  if (!NodeFS.existsSync(overlaysRoot)) return;

  // Remove overlay trees belonging to previous shell builds unless they still hold an unfinished
  // trial record or actual database backup payloads (ignoring empty scaffold directories).
  const shellEntries = await NodeFSP.readdir(overlaysRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of shellEntries) {
    if (!entry.isDirectory() || entry.name === input.shellBuildId) continue;
    const otherShellDir = NodePath.join(overlaysRoot, entry.name);
    if (NodeFS.existsSync(NodePath.join(otherShellDir, MTALK_OVERLAY_TRIAL_FILE))) continue;
    if (hasOverlayDatabaseBackupsSync(otherShellDir)) continue;
    await NodeFSP.rm(otherShellDir, {
      recursive: true,
      force: true,
    }).catch(() => undefined);
  }

  // Within the current shell root, keep active + previous/queued generations (at most 2).
  // Never prune in-flight `*.staging-*` directories or recently created generations that a
  // concurrent stager may have just renamed before writing `request.json`.
  const shellRoot = overlayShellRoot(input.baseDir, input.shellBuildId);
  const entries = await NodeFSP.readdir(shellRoot, { withFileTypes: true }).catch(() => []);
  const genDirs: Array<{
    readonly name: string;
    readonly fullPath: string;
    readonly mtimeMs: number;
  }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("gen-")) continue;
    if (entry.name.includes(".staging-")) continue;
    const genId = entry.name.slice("gen-".length);
    if (input.keepGenerationIds.has(genId)) continue;
    const fullPath = NodePath.join(shellRoot, entry.name);
    const stat = await NodeFSP.stat(fullPath).catch(() => null);
    const mtimeMs = stat?.mtimeMs ?? 0;
    if (mtimeMs > 0 && input.nowMs - mtimeMs < RECENT_GENERATION_PRUNE_GRACE_MS) continue;
    genDirs.push({ name: entry.name, fullPath, mtimeMs });
  }
  genDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const maxExtras = Math.max(0, 2 - input.keepGenerationIds.size);
  for (const stale of genDirs.slice(maxExtras)) {
    await NodeFSP.rm(stale.fullPath, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function clearStaleSignals(signalsDir: string): Promise<void> {
  const entries = await NodeFSP.readdir(signalsDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    await NodeFSP.rm(NodePath.join(signalsDir, entry.name), { force: true }).catch(() => undefined);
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

  // Cache LaunchAgent plist detection at startup so ElectronProtocol asset requests stay lock-free.
  const launchdServiceManaged = isLaunchdServiceManagedHome(environment.baseDir);
  let serviceAttached = false;
  let recoveryBlocked = false;
  const isDisabledForService = () => serviceAttached || launchdServiceManaged;

  let cachedActive: ActiveOverlayResolution | null = isDisabledForService()
    ? null
    : resolveActiveOverlaySync({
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
    if (isDisabledForService()) {
      cachedActive = null;
      return null;
    }
    cachedActive = resolveActiveOverlaySync({
      baseDir: environment.baseDir,
      shellStamp,
    });
    return cachedActive;
  };

  const writeStatus = (status: Omit<MtalkOverlayStatus, "schemaVersion" | "updatedAt">) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        tryFs("write overlay status", () =>
          writeJsonFileAtomic(overlayStatusPath(environment.baseDir, shellBuildId), {
            schemaVersion: 1 as const,
            ...status,
            updatedAt: DateTime.formatIso(now),
          }),
        ),
      ),
      Effect.catchCause((cause) =>
        logWarning("failed to write overlay status", { cause: String(cause) }),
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
    if (isDisabledForService()) {
      return {
        entryPath: bundledEntryPath,
        args: bundledArgs,
        envPatch: {},
      };
    }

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
          [MTALK_OVERLAY_SUPERVISOR_PID_ENV]: String(process.pid),
        },
        claimTrialExit: (exit) =>
          Ref.get(activeTrialRef).pipe(
            Effect.flatMap((current) => {
              if (!current || current.trialId !== trial.trialId) {
                return Effect.succeed(false);
              }
              return Deferred.succeed(trial.exitDeferred, exit).pipe(Effect.as(true));
            }),
          ),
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
        claimTrialExit: (exit) =>
          Ref.get(revertProbeExitRef).pipe(
            Effect.flatMap((current) => {
              if (current !== revertProbe) {
                return Effect.succeed(false);
              }
              return Deferred.succeed(revertProbe, exit).pipe(Effect.as(true));
            }),
          ),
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
    if (isDisabledForService()) {
      cachedActive = null;
      return true;
    }

    const trialPath = overlayTrialPath(environment.baseDir, shellBuildId);
    const trialFileExists = NodeFS.existsSync(trialPath);
    let pendingTrial: MtalkOverlayTrialRecord | null = null;
    if (trialFileExists) {
      const parsedTrial = yield* tryFs("read trial record", async () => {
        const raw = JSON.parse(await NodeFSP.readFile(trialPath, "utf8")) as unknown;
        if (typeof raw !== "object" || raw === null) {
          throw new Error("Invalid overlay trial.json schema");
        }
        const record = raw as Partial<MtalkOverlayTrialRecord>;
        if (
          record.schemaVersion !== 1 ||
          typeof record.trialId !== "string" ||
          !isValidOverlayTrialId(record.trialId) ||
          typeof record.candidateId !== "string" ||
          !isValidOverlayGenerationId(record.candidateId) ||
          typeof record.requestId !== "string" ||
          record.requestId.trim().length === 0 ||
          (record.previousId !== null &&
            (typeof record.previousId !== "string" ||
              !isValidOverlayGenerationId(record.previousId)))
        ) {
          throw new Error("Invalid overlay trial.json schema or identifier");
        }
        return record as MtalkOverlayTrialRecord;
      }).pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
      );
      if (!parsedTrial.ok) {
        recoveryBlocked = true;
        yield* logWarning(
          "corrupt or unreadable overlay trial.json at boot; preserving backups and keeping backend stopped",
          {
            trialPath,
            error: parsedTrial.error.message,
          },
        );
        yield* dialog
          .showErrorBox(
            m(msg("Could not recover interrupted Velo update")),
            m(
              msg(
                "An interrupted app-code update left an unreadable trial.json file. Your database backups were kept intact in ~/.velo/overlays so nothing is overwritten. Inspect or remove trial.json and restore from db-backup before relaunching.",
              ),
            ),
          )
          .pipe(Effect.ignore);
        return false;
      }
      pendingTrial = parsedTrial.value;
    }
    const active = refreshCachedActive();

    let preservePendingTrialBackupId: string | undefined;

    if (pendingTrial) {
      // Fail closed if `pending` cannot be inspected so an ambiguous trial is never discarded.
      const pendingProbe = yield* tryFs("check restore pending", () =>
        dbRunner.run("pending", pendingTrial.trialId),
      ).pipe(
        Effect.map((result) => ({ ok: true as const, pending: result.pending === true })),
        Effect.orElseSucceed(() => ({ ok: false as const, pending: true })),
      );

      const cleanupClaimedRequestsForId = (requestId: string) =>
        tryFs("clean claimed requests for trial", async () => {
          const shellDir = overlayShellRoot(environment.baseDir, shellBuildId);
          const entries = await NodeFSP.readdir(shellDir, { withFileTypes: true }).catch(() => []);
          for (const entry of entries) {
            if (!entry.isFile() || !entry.name.startsWith(CLAIMED_REQUEST_PREFIX)) continue;
            const claimedPath = NodePath.join(shellDir, entry.name);
            const claimedReq = await readJsonFile<MtalkOverlayRequest>(claimedPath);
            if (!claimedReq || claimedReq.requestId === requestId) {
              await NodeFSP.rm(claimedPath, { force: true }).catch(() => undefined);
            }
          }
        }).pipe(Effect.ignore);

      if (
        Boolean(pendingTrial.committedAt) &&
        active?.meta.generationId === pendingTrial.candidateId &&
        pendingProbe.ok &&
        !pendingProbe.pending
      ) {
        yield* logInfo("cleaning up already-committed overlay trial at boot", {
          trialId: pendingTrial.trialId,
          candidateId: pendingTrial.candidateId,
        });
        yield* tryFs("discard committed trial backup", () =>
          dbRunner.run("discard", pendingTrial.trialId),
        ).pipe(Effect.ignore);
        yield* tryFs("remove committed trial record", () =>
          NodeFSP.rm(trialPath, { force: true }),
        ).pipe(Effect.ignore);
        yield* cleanupClaimedRequestsForId(pendingTrial.requestId);
      } else {
        yield* logWarning("recovering interrupted overlay trial at boot; restoring databases", {
          trialId: pendingTrial.trialId,
          candidateId: pendingTrial.candidateId,
          restorePending: pendingProbe.pending,
          committedAt: pendingTrial.committedAt ?? null,
        });
        const restoreResult = yield* tryFs("restore databases at boot", () =>
          dbRunner.run("restore", pendingTrial.trialId),
        ).pipe(
          Effect.map(() => ({ ok: true as const })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
        );

        if (!restoreResult.ok) {
          recoveryBlocked = true;
          preservePendingTrialBackupId = pendingTrial.trialId;
          yield* logWarning(
            "overlay boot database restore failed; preserving backup and keeping backend stopped",
            {
              trialId: pendingTrial.trialId,
              error: restoreResult.error.message,
            },
          );
          yield* writeStatus({
            requestId: pendingTrial.requestId,
            action: "activate",
            state: "failed",
            generationId: pendingTrial.previousId,
            releaseTag: pendingTrial.releaseTag,
            message: `Database restore failed at boot (${restoreResult.error.message}). Backups were preserved for retry.`,
          });
          yield* dialog
            .showErrorBox(
              m(msg("Could not restore Velo database backup")),
              m(
                msg(
                  "An interrupted app-code update could not finish restoring its database backup. Your backup files were kept intact in ~/.velo/overlays (see trial.json and db-backup). Free disk space or fix permissions, then relaunch Velo to retry.",
                ),
              ),
            )
            .pipe(Effect.ignore);
          return false;
        }

        // If the interrupted trial had already swapped `current` to candidate, restore `current` too.
        if (active?.meta.generationId === pendingTrial.candidateId) {
          const linkPath = overlayCurrentLinkPath(environment.baseDir, shellBuildId);
          const symlinkRestore =
            pendingTrial.previousId && isValidOverlayGenerationId(pendingTrial.previousId)
              ? yield* tryFs("restore previous current symlink", () =>
                  swapSymlinkAtomic(`gen-${pendingTrial.previousId}`, linkPath),
                ).pipe(
                  Effect.map(() => ({ ok: true as const })),
                  Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
                )
              : yield* tryFs("remove candidate current symlink", () =>
                  NodeFSP.rm(linkPath, { force: true }),
                ).pipe(
                  Effect.map(() => ({ ok: true as const })),
                  Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
                );

          if (!symlinkRestore.ok) {
            recoveryBlocked = true;
            preservePendingTrialBackupId = pendingTrial.trialId;
            yield* logWarning(
              "overlay boot symlink rollback failed; preserving recovery state and keeping backend stopped",
              {
                trialId: pendingTrial.trialId,
                error: symlinkRestore.error.message,
              },
            );
            yield* writeStatus({
              requestId: pendingTrial.requestId,
              action: "activate",
              state: "failed",
              generationId: pendingTrial.previousId,
              releaseTag: pendingTrial.releaseTag,
              message: `Could not restore previous overlay symlink at boot (${symlinkRestore.error.message}).`,
            });
            yield* dialog
              .showErrorBox(
                m(msg("Could not restore previous Velo version")),
                m(
                  msg(
                    "An interrupted app-code update could not finish restoring the previous version pointer. Your backup files were kept intact in ~/.velo/overlays.",
                  ),
                ),
              )
              .pipe(Effect.ignore);
            return false;
          }
        }

        yield* tryFs("discard restored trial backup", () =>
          dbRunner.run("discard", pendingTrial.trialId),
        ).pipe(Effect.ignore);
        const failedAt = DateTime.formatIso(yield* DateTime.now);
        const candidateMeta = readJsonFileSync<MtalkOverlayGenerationMeta>(
          NodePath.join(
            overlayGenerationDir(environment.baseDir, shellBuildId, pendingTrial.candidateId),
            MTALK_OVERLAY_META_FILE,
          ),
        );
        const failedIds =
          candidateMeta &&
          typeof candidateMeta.releaseTag === "string" &&
          candidateMeta.releaseTag.trim().length > 0 &&
          typeof candidateMeta.appCodeBuildId === "string" &&
          candidateMeta.appCodeBuildId.trim().length > 0
            ? [pendingTrial.candidateId, overlayBaseGenerationId(candidateMeta)]
            : [pendingTrial.candidateId];
        yield* tryFs("record failed generation", () =>
          recordFailedGeneration(
            environment.baseDir,
            shellBuildId,
            failedIds,
            "Interrupted during trial startup; restored previous databases at boot.",
            failedAt,
          ),
        ).pipe(Effect.ignore);
        yield* writeStatus({
          requestId: pendingTrial.requestId,
          action: "activate",
          state: "rolled-back",
          generationId: pendingTrial.previousId,
          releaseTag: pendingTrial.releaseTag,
          message: "Interrupted overlay trial rolled back at boot.",
        });
        yield* tryFs("remove rolled-back trial record", () =>
          NodeFSP.rm(trialPath, { force: true }),
        ).pipe(Effect.ignore);
        // Remove any leftover claimed-request file belonging to the interrupted trial.
        yield* cleanupClaimedRequestsForId(pendingTrial.requestId);
      }
    }

    // Recover any orphaned `request.claimed-*.json` from an Electron crash before `trial.json` was written.
    // Use atomic non-replacing `link(2)` (EEXIST keeps any newer `request.json` intact) sorted newest-first.
    const reqPath = overlayRequestPath(environment.baseDir, shellBuildId);
    yield* tryFs("recover orphaned claimed requests", async () => {
      const shellDir = overlayShellRoot(environment.baseDir, shellBuildId);
      const entries = await NodeFSP.readdir(shellDir, { withFileTypes: true }).catch(() => []);
      const claimedFiles: Array<{ readonly path: string; readonly mtimeMs: number }> = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.startsWith(CLAIMED_REQUEST_PREFIX)) continue;
        const claimedPath = NodePath.join(shellDir, entry.name);
        const stat = await NodeFSP.stat(claimedPath).catch(() => null);
        claimedFiles.push({ path: claimedPath, mtimeMs: stat?.mtimeMs ?? 0 });
      }
      claimedFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const item of claimedFiles) {
        let shouldUnlinkClaim = true;
        try {
          await NodeFSP.link(item.path, reqPath);
        } catch (error) {
          const code =
            typeof error === "object" && error !== null && "code" in error
              ? (error as { code?: unknown }).code
              : undefined;
          // EEXIST means a newer request.json already exists (or a newer orphan claim won).
          if (code !== "EEXIST" && code !== "ENOENT") {
            shouldUnlinkClaim = false;
          }
        }
        if (shouldUnlinkClaim) {
          await NodeFSP.rm(item.path, { force: true }).catch(() => undefined);
        }
      }
    }).pipe(Effect.ignore);

    const currentShellRoot = overlayShellRoot(environment.baseDir, shellBuildId);
    if (hasOverlayDatabaseBackupsSync(currentShellRoot)) {
      yield* tryFs("prune orphaned overlay backups", () =>
        dbRunner.run("prune", preservePendingTrialBackupId),
      ).pipe(Effect.ignore);
    } else if (NodeFS.existsSync(overlayDbBackupRoot(environment.baseDir, shellBuildId))) {
      // Remove empty backup scaffold directories inline without spawning a helper subprocess.
      yield* tryFs("clean empty backup scaffolds", async () => {
        const backupRoot = overlayDbBackupRoot(environment.baseDir, shellBuildId);
        for (const dbName of MTALK_TRIAL_DB_FILES) {
          const dbBase = NodePath.join(backupRoot, dbName);
          await NodeFSP.rmdir(NodePath.join(dbBase, "runtime", "db-backup")).catch(() => undefined);
          await NodeFSP.rmdir(NodePath.join(dbBase, "runtime")).catch(() => undefined);
          await NodeFSP.rmdir(dbBase).catch(() => undefined);
        }
        await NodeFSP.rmdir(backupRoot).catch(() => undefined);
      }).pipe(Effect.ignore);
    }
    yield* tryFs("clear stale trial signals", () =>
      clearStaleSignals(overlayTrialSignalsDir(environment.baseDir, shellBuildId)),
    ).pipe(Effect.ignore);

    const finalActive = refreshCachedActive();
    const keepIds = new Set<string>(finalActive ? [finalActive.meta.generationId] : []);
    // Preserve any queued generation staged while Electron was closed.
    const queuedRequest = yield* tryFs("read queued request before prune", () =>
      readJsonFile<MtalkOverlayRequest>(overlayRequestPath(environment.baseDir, shellBuildId)),
    ).pipe(Effect.orElseSucceed(() => null));
    if (
      queuedRequest?.schemaVersion === 1 &&
      queuedRequest.action === "activate" &&
      queuedRequest.generationId &&
      isValidOverlayGenerationId(queuedRequest.generationId)
    ) {
      keepIds.add(queuedRequest.generationId);
    }

    const bootNowMs = yield* Clock.currentTimeMillis;
    yield* tryFs("prune old overlays", () =>
      pruneOldOverlays({
        baseDir: environment.baseDir,
        shellBuildId,
        keepGenerationIds: keepIds,
        nowMs: bootNowMs,
      }),
    ).pipe(Effect.ignore);
    return true;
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
    const previousTarget = yield* tryFs("read current overlay symlink", () =>
      NodeFSP.readlink(linkPath),
    ).pipe(Effect.orElseSucceed(() => previous.generationDir));

    yield* logInfo("reverting to bundled app code", {
      previousReleaseTag: previous.meta.releaseTag,
      previousGenerationId: previous.meta.generationId,
    });

    yield* backend.stop();
    yield* tryFs("remove overlay current symlink", () =>
      NodeFSP.rm(linkPath, { force: true }),
    ).pipe(Effect.ignore);
    refreshCachedActive();

    const exitDeferred = yield* Deferred.make<{
      readonly reason: string;
      readonly code: Option.Option<number>;
    }>();
    yield* Ref.set(revertProbeExitRef, exitDeferred);

    const rawProbeOutcome = yield* Effect.ensuring(
      Effect.gen(function* () {
        yield* backend.start;
        return yield* Effect.raceFirst(
          Deferred.await(exitDeferred).pipe(
            Effect.map((exit) => ({ kind: "exited" as const, exit })),
          ),
          backend
            .waitForReady(REVERT_READY_TIMEOUT)
            .pipe(
              Effect.map((ready) => ({ kind: ready ? ("ready" as const) : ("timeout" as const) })),
            ),
        );
      }),
      Ref.set(revertProbeExitRef, null),
    );
    // If `waitForReady` returned false on the same tick `claimTrialExit` completed `exitDeferred`,
    // prefer the recorded exit so exit 76 is never misclassified as a timeout.
    const polledExit = yield* Deferred.poll(exitDeferred);
    const probeOutcome =
      rawProbeOutcome.kind !== "exited" && Option.isSome(polledExit)
        ? { kind: "exited" as const, exit: yield* polledExit.value }
        : rawProbeOutcome;

    if (
      probeOutcome.kind === "exited" &&
      Option.getOrUndefined(probeOutcome.exit.code) === INCOMPATIBLE_DATABASE_EXIT_CODE
    ) {
      yield* logWarning("bundled app rejected forward-migrated database; restoring overlay", {
        previousReleaseTag: previous.meta.releaseTag,
      });
      const restoreLink = yield* tryFs("restore overlay symlink after exit 76", () =>
        swapSymlinkAtomic(previousTarget, linkPath),
      ).pipe(
        Effect.map(() => ({ ok: true as const })),
        Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
      );
      if (!restoreLink.ok) {
        recoveryBlocked = true;
        yield* logWarning(
          "could not restore overlay symlink after exit 76; keeping backend stopped",
          {
            error: restoreLink.error.message,
          },
        );
        if (requestId) {
          yield* writeStatus({
            requestId,
            action: "revert",
            state: "failed",
            generationId: previous.meta.generationId,
            releaseTag: previous.meta.releaseTag,
            message: `Cannot revert to bundled app code and restoring the overlay symlink failed (${restoreLink.error.message}).`,
          });
        }
        yield* dialog
          .showErrorBox(
            m(msg("Could not revert to bundled app code")),
            m(
              msg(
                "Your database was migrated by the newer app-code update and Velo could not restore the previous overlay symlink. Please reinstall the latest Velo update.",
              ),
            ),
          )
          .pipe(Effect.ignore);
        return false;
      }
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
          m(msg("Could not revert to bundled app code")),
          m(
            msg(
              "Your database was migrated by the newer app-code update, so the older bundled server cannot open it. Velo restored the active update.",
            ),
          ),
        )
        .pipe(Effect.ignore);
      return false;
    }

    if (probeOutcome.kind === "timeout") {
      notifyOverlayChanged();
      if (requestId) {
        yield* writeStatus({
          requestId,
          action: "revert",
          state: "failed",
          generationId: null,
          releaseTag: shellStamp.releaseTag,
          message: "Timed out waiting for bundled app code to become ready after revert.",
        });
      }
      return false;
    }

    if (probeOutcome.kind === "exited") {
      // Unexpected non-76 exit; probe is cleared so normal backend restart handling applies.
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
    claimedReqPath: string,
  ) {
    // `claimedReqPath` is exclusively owned by this invocation (atomically renamed from `request.json`),
    // so removing it can never discard a concurrently staged newer `request.json`.
    const removeRequest = () =>
      tryFs("remove claimed overlay request", () =>
        NodeFSP.rm(claimedReqPath, { force: true }),
      ).pipe(Effect.ignore);

    const generationId = request.generationId?.trim();
    if (!generationId || !isValidOverlayGenerationId(generationId)) {
      yield* writeStatus({
        requestId: request.requestId,
        action: "activate",
        state: "failed",
        generationId: null,
        releaseTag: request.releaseTag ?? null,
        message: "Overlay activation request has a missing or invalid generationId.",
      });
      yield* removeRequest();
      return;
    }

    const shellRoot = overlayShellRoot(environment.baseDir, shellBuildId);
    const resolvedShellRoot = yield* tryFs("resolve overlay shell root", () =>
      NodeFSP.realpath(shellRoot),
    ).pipe(Effect.orElseSucceed(() => null));
    const candidateDirRaw = overlayGenerationDir(environment.baseDir, shellBuildId, generationId);
    const candidateDir = yield* tryFs("resolve candidate overlay dir", () =>
      NodeFSP.realpath(candidateDirRaw),
    ).pipe(Effect.orElseSucceed(() => null));
    const insideShellRoot =
      resolvedShellRoot !== null &&
      candidateDir !== null &&
      candidateDir.startsWith(`${resolvedShellRoot}${NodePath.sep}`);

    const meta =
      insideShellRoot && candidateDir
        ? readJsonFileSync<MtalkOverlayGenerationMeta>(
            NodePath.join(candidateDir, MTALK_OVERLAY_META_FILE),
          )
        : null;

    if (
      !insideShellRoot ||
      !candidateDir ||
      !meta ||
      meta.schemaVersion !== 1 ||
      typeof meta.releaseTag !== "string" ||
      meta.releaseTag.trim().length === 0 ||
      typeof meta.appCodeBuildId !== "string" ||
      meta.appCodeBuildId.trim().length === 0 ||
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
        message: "Staged app-code overlay is missing or incompatible with this Velo shell.",
      });
      yield* removeRequest();
      return;
    }

    const baseGenerationId = overlayBaseGenerationId(meta);
    if (!request.force) {
      const failedRecord = yield* tryFs("read failed generations record", () =>
        readJsonFile<MtalkOverlayFailedRecord>(
          overlayFailedPath(environment.baseDir, shellBuildId),
        ),
      ).pipe(Effect.orElseSucceed(() => null));
      const priorFailure =
        failedRecord?.failed[generationId] ?? failedRecord?.failed[baseGenerationId];
      if (priorFailure) {
        yield* writeStatus({
          requestId: request.requestId,
          action: "activate",
          state: "failed",
          generationId,
          releaseTag: meta.releaseTag,
          message: `Skipped previously failed overlay ${generationId}: ${priorFailure.reason}`,
        });
        yield* removeRequest();
        return;
      }
    }

    yield* writeStatus({
      requestId: request.requestId,
      action: "activate",
      state: "running",
      generationId,
      releaseTag: meta.releaseTag,
      message: `Activating app-code overlay ${meta.releaseTag}…`,
    });

    const blockerResult = yield* tryFs("check disk space for database backup", () =>
      dbRunner.run("blocker"),
    ).pipe(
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
      yield* removeRequest();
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
      yield* removeRequest();
      return;
    }

    const previous = refreshCachedActive();
    const linkPath = overlayCurrentLinkPath(environment.baseDir, shellBuildId);
    const previousTarget = previous
      ? yield* tryFs("read previous current symlink", () => NodeFSP.readlink(linkPath)).pipe(
          Effect.orElseSucceed(() => `gen-${previous.meta.generationId}`),
        )
      : null;

    const nowMs = yield* Clock.currentTimeMillis;
    const startedAt = DateTime.formatIso(yield* DateTime.now);
    const trialId = `trial-${nowMs}-${NodeCrypto.randomBytes(4).toString("hex")}`;
    const trialPath = overlayTrialPath(environment.baseDir, shellBuildId);
    const signalsDir = overlayTrialSignalsDir(environment.baseDir, shellBuildId);

    const trialRecord: MtalkOverlayTrialRecord = {
      schemaVersion: 1,
      trialId,
      requestId: request.requestId,
      candidateId: generationId,
      previousId: previous?.meta.generationId ?? null,
      releaseTag: meta.releaseTag,
      startedAt,
    };

    const prepSetup = yield* Effect.gen(function* () {
      yield* tryFs("create trial signals dir", () =>
        NodeFSP.mkdir(signalsDir, { recursive: true, mode: 0o700 }),
      );
      yield* tryFs("write trial record", () => writeJsonFileAtomic(trialPath, trialRecord));
    }).pipe(
      Effect.map(() => ({ ok: true as const })),
      Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
    );

    if (!prepSetup.ok) {
      yield* writeStatus({
        requestId: request.requestId,
        action: "activate",
        state: "failed",
        generationId: previous?.meta.generationId ?? null,
        releaseTag: meta.releaseTag,
        message: prepSetup.error.message,
      });
      yield* removeRequest();
      return;
    }

    // `trial.json` is now durable; safe to consume `request.json`.
    yield* removeRequest();

    yield* logInfo("starting overlay trial", {
      trialId,
      candidateId: generationId,
      releaseTag: meta.releaseTag,
      previousId: previous?.meta.generationId ?? null,
    });

    // Stop the old backend BEFORE snapshotting all four SQLite databases + WAL/SHM.
    yield* backend.stop();

    let backendStoppedNeedsRecovery = true;
    let backupCreated = false;
    let symlinkSwapped = false;

    const preparedPath = overlayTrialSignalPath(signalsDir, "prepared", trialId);
    const committedPath = overlayTrialSignalPath(signalsDir, "committed", trialId);
    const ackedPath = overlayTrialSignalPath(signalsDir, "acked", trialId);
    const abortedPath = overlayTrialSignalPath(signalsDir, "aborted", trialId);

    const restorePreviousSymlink = Effect.gen(function* () {
      if (!symlinkSwapped) return { ok: true as const };
      const result = previousTarget
        ? yield* tryFs("restore previous symlink", () =>
            swapSymlinkAtomic(previousTarget, linkPath),
          ).pipe(
            Effect.map(() => ({ ok: true as const })),
            Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
          )
        : yield* tryFs("remove candidate symlink", () =>
            NodeFSP.rm(linkPath, { force: true }),
          ).pipe(
            Effect.map(() => ({ ok: true as const })),
            Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
          );
      if (result.ok) {
        symlinkSwapped = false;
        refreshCachedActive();
      }
      return result;
    });

    const rollbackWithRestore = Effect.fn("desktop.overlay.rollbackWithRestore")(function* (
      failureReason: string,
    ) {
      yield* logWarning("overlay trial failed; rolling back databases and restarting previous", {
        trialId,
        candidateId: generationId,
        failureReason,
      });

      const abortedAt = DateTime.formatIso(yield* DateTime.now);
      yield* tryFs("write aborted signal", () =>
        writeJsonFileAtomic(abortedPath, {
          trialId,
          reason: failureReason,
          abortedAt,
        }),
      ).pipe(Effect.ignore);
      yield* Ref.set(activeTrialRef, null);
      yield* backend.stop();
      const symlinkRestored = yield* restorePreviousSymlink;

      if (!symlinkRestored.ok) {
        recoveryBlocked = true;
        backendStoppedNeedsRecovery = false;
        yield* logWarning(
          "overlay rollback symlink restore failed; preserving backup and keeping backend stopped",
          {
            trialId,
            error: symlinkRestored.error.message,
          },
        );
        yield* writeStatus({
          requestId: request.requestId,
          action: "activate",
          state: "failed",
          generationId: previous?.meta.generationId ?? null,
          releaseTag: meta.releaseTag,
          message: `${failureReason} Restoring the previous overlay symlink also failed (${symlinkRestored.error.message}); backups were preserved.`,
        });
        yield* dialog
          .showErrorBox(
            m(msg("Could not restore previous Velo version")),
            m(
              msg(
                "The app-code update failed and restoring the previous version pointer did not complete. Your backup files were kept intact in ~/.velo/overlays.",
              ),
            ),
          )
          .pipe(Effect.ignore);
        return;
      }

      if (backupCreated) {
        const restoreOutcome = yield* tryFs("restore overlay databases", () =>
          dbRunner.run("restore", trialId),
        ).pipe(
          Effect.map(() => ({ ok: true as const })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
        );

        if (!restoreOutcome.ok) {
          // Preserve backups and `trial.json`; NEVER boot the backend on a torn database.
          recoveryBlocked = true;
          backendStoppedNeedsRecovery = false;
          yield* logWarning(
            "overlay rollback database restore failed; preserving backup and keeping backend stopped",
            {
              trialId,
              error: restoreOutcome.error.message,
            },
          );
          yield* writeStatus({
            requestId: request.requestId,
            action: "activate",
            state: "failed",
            generationId: previous?.meta.generationId ?? null,
            releaseTag: meta.releaseTag,
            message: `${failureReason} Database restore also failed (${restoreOutcome.error.message}); backups were preserved.`,
          });
          yield* dialog
            .showErrorBox(
              m(msg("Could not restore Velo database backup")),
              m(
                msg(
                  "The app-code update failed and restoring the previous database backup did not complete. Your backup files were kept intact in ~/.velo/overlays.",
                ),
              ),
            )
            .pipe(Effect.ignore);
          return;
        }

        yield* tryFs("discard restored backup", () => dbRunner.run("discard", trialId)).pipe(
          Effect.ignore,
        );
      }

      yield* tryFs("record failed generation", () =>
        recordFailedGeneration(
          environment.baseDir,
          shellBuildId,
          [generationId, baseGenerationId],
          failureReason,
          abortedAt,
        ),
      ).pipe(Effect.ignore);
      yield* tryFs("remove rolled-back trial record", () =>
        NodeFSP.rm(trialPath, { force: true }),
      ).pipe(Effect.ignore);
      yield* tryFs("remove trial signals", () =>
        Promise.all([
          NodeFSP.rm(preparedPath, { force: true }),
          NodeFSP.rm(committedPath, { force: true }),
          NodeFSP.rm(ackedPath, { force: true }),
          NodeFSP.rm(abortedPath, { force: true }),
        ]),
      ).pipe(Effect.ignore);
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
      backendStoppedNeedsRecovery = false;
    });

    yield* Effect.ensuring(
      Effect.gen(function* () {
        const backupOutcome = yield* tryFs("snapshot overlay databases", () =>
          dbRunner.run("backup", trialId),
        ).pipe(
          Effect.map(() => ({ ok: true as const })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
        );

        if (!backupOutcome.ok) {
          yield* logWarning("overlay database snapshot failed; restarting previous backend", {
            trialId,
            error: backupOutcome.error.message,
          });
          yield* tryFs("discard partial backup", () => dbRunner.run("discard", trialId)).pipe(
            Effect.ignore,
          );
          yield* tryFs("remove failed-backup trial record", () =>
            NodeFSP.rm(trialPath, { force: true }),
          ).pipe(Effect.ignore);
          yield* writeStatus({
            requestId: request.requestId,
            action: "activate",
            state: "failed",
            generationId: previous?.meta.generationId ?? null,
            releaseTag: meta.releaseTag,
            message: backupOutcome.error.message,
          });
          yield* backend.start;
          backendStoppedNeedsRecovery = false;
          return;
        }
        backupCreated = true;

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
          Deferred.await(exitDeferred).pipe(
            Effect.map((exit) => ({ kind: "exited" as const, exit })),
          ),
        );

        const exitedBeforeCommit =
          outcome.kind === "prepared" ? yield* Deferred.isDone(exitDeferred) : false;

        if (outcome.kind === "prepared" && !exitedBeforeCommit) {
          // Durably commit the new generation BEFORE releasing the candidate's activation gate.
          const commitWriteOutcome = yield* Effect.gen(function* () {
            const committedAt = DateTime.formatIso(yield* DateTime.now);
            yield* tryFs("swap overlay current symlink", () =>
              swapSymlinkAtomic(`gen-${generationId}`, linkPath),
            );
            symlinkSwapped = true;
            refreshCachedActive();
            yield* tryFs("write committed signal", () =>
              writeJsonFileAtomic(committedPath, {
                trialId,
                committedAt,
              }),
            );
          }).pipe(
            Effect.map(() => ({ ok: true as const })),
            Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
          );

          if (!commitWriteOutcome.ok) {
            yield* rollbackWithRestore(commitWriteOutcome.error.message);
            return;
          }

          // Wait for the candidate server to acknowledge `committed` (or exit) before discarding backups.
          const waitAcked = Effect.gen(function* () {
            const deadline = (yield* Clock.currentTimeMillis) + TRIAL_ACK_TIMEOUT_MS;
            while ((yield* Clock.currentTimeMillis) < deadline) {
              if (NodeFS.existsSync(ackedPath)) {
                return { kind: "acked" as const };
              }
              yield* Effect.sleep(TRIAL_POLL_INTERVAL);
            }
            return { kind: "timeout" as const };
          });

          const ackOutcome = yield* Effect.raceFirst(
            waitAcked,
            Deferred.await(exitDeferred).pipe(
              Effect.map((exit) => ({ kind: "exited" as const, exit })),
            ),
          );

          if (ackOutcome.kind !== "acked") {
            const ackFailureReason =
              ackOutcome.kind === "timeout"
                ? "Candidate server did not acknowledge overlay commit within 30 seconds."
                : `Candidate server exited before acknowledging commit (${ackOutcome.exit.reason}).`;
            yield* rollbackWithRestore(ackFailureReason);
            return;
          }

          yield* Ref.set(activeTrialRef, null);
          backendStoppedNeedsRecovery = false;

          // Clear `trial.json` BEFORE discarding database backups (`rm` works even under ENOSPC).
          // If removing fails, fall back to marking `committedAt`; NEVER discard backups unless
          // `trial.json` is durably cleared or marked committed so boot cannot roll back without backups.
          const trialCleared = yield* tryFs("remove committed trial record", () =>
            NodeFSP.rm(trialPath, { force: true }),
          ).pipe(
            Effect.as(true),
            Effect.catch(() =>
              DateTime.now.pipe(
                Effect.flatMap((now) =>
                  tryFs("mark trial committed", () =>
                    writeJsonFileAtomic(trialPath, {
                      ...trialRecord,
                      committedAt: DateTime.formatIso(now),
                    } satisfies MtalkOverlayTrialRecord),
                  ),
                ),
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              ),
            ),
          );
          if (trialCleared) {
            yield* tryFs("discard committed trial backup", () =>
              dbRunner.run("discard", trialId),
            ).pipe(Effect.ignore);
          } else {
            yield* logWarning(
              "could not clear or mark committed trial.json; keeping database backup intact",
              { trialId },
            );
          }
          yield* tryFs("remove committed trial signals", () =>
            Promise.all([
              NodeFSP.rm(preparedPath, { force: true }),
              NodeFSP.rm(ackedPath, { force: true }),
              NodeFSP.rm(committedPath, { force: true }),
            ]),
          ).pipe(Effect.ignore);

          const keepIds = new Set<string>([generationId]);
          if (previous?.meta.generationId) keepIds.add(previous.meta.generationId);
          // Preserve any newer update queued while this trial was running.
          const pendingNextReq = yield* tryFs("read queued request before commit prune", () =>
            readJsonFile<MtalkOverlayRequest>(
              overlayRequestPath(environment.baseDir, shellBuildId),
            ),
          ).pipe(Effect.orElseSucceed(() => null));
          if (
            pendingNextReq?.schemaVersion === 1 &&
            pendingNextReq.action === "activate" &&
            pendingNextReq.generationId &&
            isValidOverlayGenerationId(pendingNextReq.generationId)
          ) {
            keepIds.add(pendingNextReq.generationId);
          }
          const commitNowMs = yield* Clock.currentTimeMillis;
          yield* tryFs("prune old overlays after commit", () =>
            pruneOldOverlays({
              baseDir: environment.baseDir,
              shellBuildId,
              keepGenerationIds: keepIds,
              nowMs: commitNowMs,
            }),
          ).pipe(Effect.ignore);

          notifyOverlayChanged();
          yield* writeStatus({
            requestId: request.requestId,
            action: "activate",
            state: "succeeded",
            generationId,
            releaseTag: meta.releaseTag,
            message: `Updated app code to ${meta.releaseTag} without restarting Velo.app.`,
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
            : outcome.kind === "exited"
              ? `Candidate server exited before activation (${outcome.exit.reason}).`
              : "Candidate server exited right after reaching prepared state.";

        yield* rollbackWithRestore(failureReason);
      }),
      Effect.suspend(() => {
        if (!backendStoppedNeedsRecovery) return Effect.void;
        return rollbackWithRestore("Unexpected error during overlay activation.").pipe(
          Effect.catchCause((cause) =>
            logWarning("overlay emergency recovery failed", { cause: String(cause) }),
          ),
        );
      }),
    );
  });

  const handlePendingRequest = (backend: DesktopBackendInstance) =>
    reconcileLock.withPermits(1)(
      Effect.gen(function* () {
        if (isDisabledForService() || recoveryBlocked) return;
        const reqPath = overlayRequestPath(environment.baseDir, shellBuildId);
        if (!NodeFS.existsSync(reqPath)) return;
        // Atomically claim `request.json` via rename so a concurrent stager writing a newer
        // `request.json` never races with this invocation's cleanup.
        const claimedPath = NodePath.join(
          overlayShellRoot(environment.baseDir, shellBuildId),
          `${CLAIMED_REQUEST_PREFIX}${process.pid}-${NodeCrypto.randomBytes(4).toString("hex")}.json`,
        );
        const claimed = yield* tryFs("claim overlay request", () =>
          NodeFSP.rename(reqPath, claimedPath),
        ).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (!claimed) return;
        const request = yield* tryFs("read claimed overlay request", () =>
          readJsonFile<MtalkOverlayRequest>(claimedPath),
        ).pipe(Effect.orElseSucceed(() => null));
        if (
          !request ||
          request.schemaVersion !== 1 ||
          typeof request.requestId !== "string" ||
          request.requestId.trim().length === 0 ||
          (request.action !== "activate" && request.action !== "revert")
        ) {
          yield* tryFs("remove invalid claimed overlay request", () =>
            NodeFSP.rm(claimedPath, { force: true }),
          ).pipe(Effect.ignore);
          return;
        }

        if (request.action === "revert") {
          yield* tryFs("remove claimed revert request", () =>
            NodeFSP.rm(claimedPath, { force: true }),
          ).pipe(Effect.ignore);
          yield* runRevert(backend, request.requestId);
        } else {
          yield* processActivateRequest(backend, request, claimedPath);
        }
      }),
    );

  const startWatcher = Effect.fn("desktop.overlay.startWatcher")(function* (
    backend: DesktopBackendInstance,
  ) {
    if (isDisabledForService()) return;
    yield* Ref.set(boundBackendRef, backend);
    const shellRoot = overlayShellRoot(environment.baseDir, shellBuildId);
    yield* tryFs("create overlay shell root", () =>
      NodeFSP.mkdir(shellRoot, { recursive: true, mode: 0o700 }),
    ).pipe(Effect.ignore);

    const supervisorPath = overlaySupervisorPath(environment.baseDir, shellBuildId);
    const startedAt = DateTime.formatIso(yield* DateTime.now);
    yield* tryFs("write supervisor liveness file", () =>
      writeJsonFileAtomic(supervisorPath, {
        schemaVersion: 1,
        pid: process.pid,
        startedAt,
      } satisfies MtalkOverlaySupervisorRecord),
    ).pipe(Effect.ignore);

    // Process any request staged while Electron was not running.
    yield* handlePendingRequest(backend).pipe(
      Effect.catchCause((cause) =>
        logWarning("initial overlay reconcile failed", { cause: String(cause) }),
      ),
    );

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
        try {
          NodeFS.rmSync(supervisorPath, { force: true });
        } catch {
          // Best-effort cleanup on shutdown.
        }
      }),
    );
  });

  const revertToBundled: DesktopOverlayService["revertToBundled"] = (opts) =>
    reconcileLock.withPermits(1)(
      Effect.gen(function* () {
        if (isDisabledForService() || recoveryBlocked) return false;
        const backend = opts?.backend ?? (yield* Ref.get(boundBackendRef));
        if (!backend) {
          const linkPath = overlayCurrentLinkPath(environment.baseDir, shellBuildId);
          const removed = yield* tryFs("remove overlay symlink without backend", () =>
            NodeFSP.rm(linkPath, { force: true }),
          ).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (!removed) return false;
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
    isOverlayActive: () => !isDisabledForService() && cachedActive !== null,
    activeReleaseTag: () =>
      !isDisabledForService() ? (cachedActive?.meta.releaseTag ?? null) : null,
    currentClientSource: () =>
      !isDisabledForService() && cachedActive
        ? { assetDirectory: cachedActive.clientDir }
        : undefined,
    setServiceAttached: (attached) => {
      serviceAttached = attached;
      refreshCachedActive();
    },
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
