// oxlint-disable effecttsgo/node-builtin-import -- Test fixtures create real temp overlay trees and symlinks on disk.
import { LEGACY_LAUNCHD_LABEL } from "@t3tools/shared/legacyIdentity";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodePathService from "@effect/platform-node/NodePath";

import {
  computeShellBuildId,
  MTALK_OVERLAY_META_FILE,
  MTALK_OVERLAY_TRIAL_DIR_ENV,
  MTALK_OVERLAY_TRIAL_ID_ENV,
  overlayCurrentLinkPath,
  overlayGenerationDir,
  overlayRequestPath,
  overlayStatusPath,
  overlayTrialPath,
  overlayTrialSignalPath,
  readJsonFileSync,
  swapSymlinkAtomic,
  writeJsonFileAtomic,
  type MtalkOverlayStatus,
} from "@t3tools/shared/mtalk/overlay";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { renderCliShim } from "../app/DesktopCliShim.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import type { DesktopBackendInstance } from "../backend/DesktopBackendManager.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { makeDesktopOverlayService, type BundledDbRunner } from "./DesktopOverlay.ts";

function makeTempDir(prefix: string): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
}

function makeFakeEnvironment(baseDir: string, resourcesPath: string, pathService: Path.Path) {
  return DesktopEnvironment.DesktopEnvironment.of({
    path: pathService,
    dirname: "/Applications/Velo.app/Contents/Resources/app.asar/apps/desktop/dist-electron",
    platform: "darwin",
    processArch: "arm64",
    isPackaged: true,
    isDevelopment: false,
    appVersion: "0.0.1",
    appPath: "/Applications/Velo.app/Contents/Resources/app.asar",
    resourcesPath,
    homeDirectory: baseDir,
    appDataDirectory: baseDir,
    baseDir,
    configuredT3Home: Option.some(baseDir),
    stateDir: NodePath.join(baseDir, "userdata"),
    desktopSettingsPath: NodePath.join(baseDir, "userdata", "desktop-settings.json"),
    clientSettingsPath: NodePath.join(baseDir, "userdata", "client-settings.json"),
    savedEnvironmentRegistryPath: NodePath.join(baseDir, "userdata", "saved-environments.json"),
    serverSettingsPath: NodePath.join(baseDir, "userdata", "settings.json"),
    logDir: NodePath.join(baseDir, "userdata", "logs"),
    browserArtifactsDir: NodePath.join(baseDir, "userdata", "browser-artifacts"),
    rootDir: "/Applications/Velo.app/Contents/Resources/app.asar",
    appRoot: "/Applications/Velo.app/Contents/Resources/app.asar",
    serverRoot: "/Applications/Velo.app/Contents/Resources/app.asar",
    backendEntryPath: "/Applications/Velo.app/Contents/Resources/app.asar/apps/server/dist/bin.mjs",
    clientAssetsDir: "/Applications/Velo.app/Contents/Resources/app.asar/apps/server/dist/client",
    backendCwd: baseDir,
    preloadPath:
      "/Applications/Velo.app/Contents/Resources/app.asar/apps/desktop/dist-electron/preload.cjs",
    previewPickPreloadPath:
      "/Applications/Velo.app/Contents/Resources/app.asar/apps/desktop/dist-electron/preview-pick-preload.cjs",
    compileCachePath:
      "/Applications/Velo.app/Contents/Resources/app.asar/apps/desktop/dist-electron/compileCache.cjs",
    overlayHookPath:
      "/Applications/Velo.app/Contents/Resources/app.asar/apps/desktop/dist-electron/mtalk/overlayHook.cjs",
    appUpdateYmlPath: NodePath.join(resourcesPath, "app-update.yml"),
    devServerUrl: Option.none(),
    devRemoteT3ServerEntryPath: Option.none(),
    configuredBackendPort: Option.none(),
    commitHashOverride: Option.none(),
    otlpTracesUrl: Option.none(),
    otlpMetricsUrl: Option.none(),
    otlpLogsUrl: Option.none(),
    otlpExportIntervalMs: 60_000,
    otlpHeaders: Option.none(),
    otlpProtocol: "http/protobuf",
    branding: {
      displayName: "Velo",
      stageLabel: "Beta",
      windowTitle: "Velo",
    } as never,
    displayName: "Velo",
    appUserModelId: "com.markwai.mtalk",
    linuxDesktopEntryName: "mtalk",
    linuxApplicationsDir: baseDir,
    desktopLauncherPath: Option.none(),
    appImagePath: Option.none(),
    defaultDesktopSettings: {} as never,
    runtimeInfo: {} as never,
    resolvePickFolderDefaultPath: () => Option.none(),
    resolveResourcePathCandidates: () => [],
  });
}

function makeFakeDialog(errors: Array<{ title: string; content: string }>) {
  return ElectronDialog.ElectronDialog.of({
    pickFolder: () => Effect.succeedNone,
    pickFiles: () => Effect.succeed([]),
    showMessageBox: () => Effect.succeed({ response: 0, checkboxChecked: false }),
    showMessageBoxSync: () => Effect.succeed(0),
    showErrorBox: (title, content) =>
      Effect.sync(() => {
        errors.push({ title, content });
      }),
  });
}

function seedShellStamp(resourcesPath: string) {
  const stamp = {
    releaseTag: "fleet-20261216-010000",
    commit: "1111111",
    builtAt: "2026-12-16T01:00:00.000Z",
    releaseRepo: "markwai/mTalk",
    arch: "arm64",
    shellCompatHash: "compat-123",
    nativeRuntimeHash: "native-456",
  };
  NodeFS.writeFileSync(
    NodePath.join(resourcesPath, "mtalk-build-info.json"),
    JSON.stringify(stamp, null, 2),
  );
  return { ...stamp, shellBuildId: computeShellBuildId(stamp)! };
}

function seedOverlayGen(
  baseDir: string,
  shell: ReturnType<typeof seedShellStamp>,
  generationId: string,
  releaseTag: string,
) {
  const dir = overlayGenerationDir(baseDir, shell.shellBuildId, generationId);
  NodeFS.mkdirSync(NodePath.join(dir, "client"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(dir, "bin.mjs"), "console.log('overlay');\n");
  NodeFS.writeFileSync(NodePath.join(dir, "client", "index.html"), "<html>overlay</html>");
  NodeFS.writeFileSync(
    NodePath.join(dir, MTALK_OVERLAY_META_FILE),
    JSON.stringify({
      schemaVersion: 1,
      generationId,
      releaseTag,
      commit: "2222222",
      builtAt: "2026-12-16T02:00:00.000Z",
      appCodeBuildId: "appcode-2222",
      shellBuildId: shell.shellBuildId,
      shellCompatHash: shell.shellCompatHash,
      nativeRuntimeHash: shell.nativeRuntimeHash,
      source: "release",
    }),
  );
  return dir;
}

describe("DesktopOverlay supervisor", () => {
  it.live("commits a healthy overlay trial after prepared signal and discards backup", () =>
    Effect.gen(function* () {
      const tmp = makeTempDir("mtalk-desktop-overlay-ok-");
      const baseDir = NodePath.join(tmp, "home");
      const resourcesPath = NodePath.join(tmp, "resources");
      NodeFS.mkdirSync(baseDir, { recursive: true });
      NodeFS.mkdirSync(resourcesPath, { recursive: true });
      const shell = seedShellStamp(resourcesPath);
      const genId = "fleet-20261216-020000-appcode";
      const concurrentGenId = "fleet-20261216-020500-appcode";
      seedOverlayGen(baseDir, shell, genId, "fleet-20261216-020000");
      let concurrentStagedDir: string | null = null;

      const dbActions: Array<string> = [];
      let trialClearedBeforeDiscard: boolean | null = null;
      const dbRunner: BundledDbRunner = {
        run: async (action) => {
          dbActions.push(action);
          if (action === "blocker") {
            // Simulate a concurrent stager writing a newer generation + request while this
            // claimed request is in flight: both must survive commit cleanup and pruning.
            concurrentStagedDir = seedOverlayGen(
              baseDir,
              shell,
              concurrentGenId,
              "fleet-20261216-020500",
            );
            await writeJsonFileAtomic(overlayRequestPath(baseDir, shell.shellBuildId), {
              schemaVersion: 1,
              requestId: "req-queued-2",
              action: "activate",
              generationId: concurrentGenId,
              releaseTag: "fleet-20261216-020500",
              requestedAt: "2026-12-16T02:05:00.000Z",
            });
          }
          if (action === "discard") {
            const trialFile = overlayTrialPath(baseDir, shell.shellBuildId);
            const exists = NodeFS.existsSync(trialFile);
            const rec = exists
              ? readJsonFileSync<{ readonly committedAt?: string }>(trialFile)
              : null;
            trialClearedBeforeDiscard = !exists || Boolean(rec?.committedAt);
          }
          return action === "blocker" ? { blocker: null } : { ok: true };
        },
      };
      const dialogErrors: Array<{ title: string; content: string }> = [];

      try {
        const pathService = yield* Path.Path;
        const overlay = yield* makeDesktopOverlayService({ dbRunner }).pipe(
          Effect.provideService(
            DesktopEnvironment.DesktopEnvironment,
            makeFakeEnvironment(baseDir, resourcesPath, pathService),
          ),
          Effect.provideService(ElectronDialog.ElectronDialog, makeFakeDialog(dialogErrors)),
        );

        let committedLaunchClaimExit:
          | ((exit: {
              readonly reason: string;
              readonly code: Option.Option<number>;
            }) => Effect.Effect<boolean>)
          | undefined;

        const backend = {
          start: Effect.gen(function* () {
            const launch = yield* overlay.resolveLaunchOverride({
              bundledEntryPath:
                "/Applications/Velo.app/Contents/Resources/app.asar/apps/server/dist/bin.mjs",
              bundledArgs: [
                "/Applications/Velo.app/Contents/Resources/app.asar/apps/server/dist/bin.mjs",
                "--bootstrap-fd",
                "3",
              ],
            });
            committedLaunchClaimExit = launch.claimTrialExit;
            const trialDir = launch.envPatch[MTALK_OVERLAY_TRIAL_DIR_ENV];
            const trialId = launch.envPatch[MTALK_OVERLAY_TRIAL_ID_ENV];
            if (trialDir && trialId) {
              yield* Effect.promise(() =>
                writeJsonFileAtomic(overlayTrialSignalPath(trialDir, "prepared", trialId), {
                  trialId,
                }),
              );
              // Simulate OverlayTrialClient observing `committed` and writing `acked`.
              yield* Effect.forkChild(
                Effect.gen(function* () {
                  const committedPath = overlayTrialSignalPath(trialDir, "committed", trialId);
                  yield* Effect.promise(() =>
                    expect
                      .poll(() => NodeFS.existsSync(committedPath), { timeout: 2_000 })
                      .toBe(true),
                  );
                  yield* Effect.promise(() =>
                    writeJsonFileAtomic(overlayTrialSignalPath(trialDir, "acked", trialId), {
                      trialId,
                    }),
                  );
                }),
              );
            }
          }),
          stop: () => Effect.void,
          waitForReady: () => Effect.succeed(true),
        } as unknown as DesktopBackendInstance;

        yield* Effect.promise(() =>
          writeJsonFileAtomic(overlayRequestPath(baseDir, shell.shellBuildId), {
            schemaVersion: 1,
            requestId: "req-ok-1",
            action: "activate",
            generationId: genId,
            releaseTag: "fleet-20261216-020000",
            requestedAt: "2026-12-16T02:00:00.000Z",
          }),
        );

        const watcherFiber = yield* Effect.forkChild(overlay.startWatcher(backend));
        const statusFile = overlayStatusPath(baseDir, shell.shellBuildId);
        yield* Effect.promise(() =>
          expect
            .poll(() => readJsonFileSync<MtalkOverlayStatus>(statusFile)?.state, { timeout: 2_000 })
            .toBe("succeeded"),
        );
        const status = readJsonFileSync<MtalkOverlayStatus>(statusFile);
        yield* Fiber.interrupt(watcherFiber);

        expect(status?.state).toBe("succeeded");
        expect(overlay.isOverlayActive()).toBe(true);
        expect(overlay.activeReleaseTag()).toBe("fleet-20261216-020000");
        expect(dbActions).toEqual(["blocker", "backup", "discard"]);
        expect(trialClearedBeforeDiscard).toBe(true);
        expect(NodeFS.existsSync(overlayTrialPath(baseDir, shell.shellBuildId))).toBe(false);
        expect(
          readJsonFileSync<{ readonly requestId?: string }>(
            overlayRequestPath(baseDir, shell.shellBuildId),
          )?.requestId,
        ).toBe("req-queued-2");
        expect(concurrentStagedDir !== null && NodeFS.existsSync(concurrentStagedDir)).toBe(true);
        // Post-commit crashes must NOT be claimed by the completed trial so DesktopBackendManager auto-restarts.
        expect(committedLaunchClaimExit).toBeDefined();
        const postCommitClaimed = yield* committedLaunchClaimExit!({
          reason: "late crash",
          code: Option.some(1),
        });
        expect(postCommitClaimed).toBe(false);
      } finally {
        NodeFS.rmSync(tmp, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(NodePathService.layer)),
  );

  it.live("rolls back databases when candidate exits before prepared", () =>
    Effect.gen(function* () {
      const tmp = makeTempDir("mtalk-desktop-overlay-fail-");
      const baseDir = NodePath.join(tmp, "home");
      const resourcesPath = NodePath.join(tmp, "resources");
      NodeFS.mkdirSync(baseDir, { recursive: true });
      NodeFS.mkdirSync(resourcesPath, { recursive: true });
      const shell = seedShellStamp(resourcesPath);
      const genId = "fleet-20261216-030000-bad";
      seedOverlayGen(baseDir, shell, genId, "fleet-20261216-030000");

      const dbActions: Array<string> = [];
      const dbRunner: BundledDbRunner = {
        run: async (action) => {
          dbActions.push(action);
          return action === "blocker" ? { blocker: null } : { ok: true };
        },
      };

      try {
        const pathService = yield* Path.Path;
        const overlay = yield* makeDesktopOverlayService({ dbRunner }).pipe(
          Effect.provideService(
            DesktopEnvironment.DesktopEnvironment,
            makeFakeEnvironment(baseDir, resourcesPath, pathService),
          ),
          Effect.provideService(ElectronDialog.ElectronDialog, makeFakeDialog([])),
        );

        const backend = {
          start: Effect.gen(function* () {
            const launch = yield* overlay.resolveLaunchOverride({
              bundledEntryPath:
                "/Applications/Velo.app/Contents/Resources/app.asar/apps/server/dist/bin.mjs",
              bundledArgs: [
                "/Applications/Velo.app/Contents/Resources/app.asar/apps/server/dist/bin.mjs",
                "--bootstrap-fd",
                "3",
              ],
            });
            if (launch.claimTrialExit) {
              const claimed = yield* launch.claimTrialExit({
                reason: "code 1",
                code: Option.some(1),
              });
              expect(claimed).toBe(true);
            }
          }),
          stop: () => Effect.void,
          waitForReady: () => Effect.succeed(true),
        } as unknown as DesktopBackendInstance;

        yield* Effect.promise(() =>
          writeJsonFileAtomic(overlayRequestPath(baseDir, shell.shellBuildId), {
            schemaVersion: 1,
            requestId: "req-fail-1",
            action: "activate",
            generationId: genId,
            releaseTag: "fleet-20261216-030000",
            requestedAt: "2026-12-16T03:00:00.000Z",
          }),
        );

        const watcherFiber = yield* Effect.forkChild(overlay.startWatcher(backend));
        const statusFile = overlayStatusPath(baseDir, shell.shellBuildId);
        yield* Effect.promise(() =>
          expect
            .poll(() => readJsonFileSync<MtalkOverlayStatus>(statusFile)?.state, { timeout: 2_000 })
            .toBe("rolled-back"),
        );
        const status = readJsonFileSync<MtalkOverlayStatus>(statusFile);
        yield* Fiber.interrupt(watcherFiber);

        expect(status?.state).toBe("rolled-back");
        expect(overlay.isOverlayActive()).toBe(false);
        expect(dbActions).toEqual(["blocker", "backup", "restore", "discard"]);
      } finally {
        NodeFS.rmSync(tmp, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(NodePathService.layer)),
  );

  it.live("preserves backup and trial.json when rollback database restore fails", () =>
    Effect.gen(function* () {
      const tmp = makeTempDir("mtalk-desktop-overlay-restore-fail-");
      const baseDir = NodePath.join(tmp, "home");
      const resourcesPath = NodePath.join(tmp, "resources");
      NodeFS.mkdirSync(baseDir, { recursive: true });
      NodeFS.mkdirSync(resourcesPath, { recursive: true });
      const shell = seedShellStamp(resourcesPath);
      const genId = "fleet-20261216-035000-restorefail";
      seedOverlayGen(baseDir, shell, genId, "fleet-20261216-035000");

      const dbActions: Array<string> = [];
      let startCalls = 0;
      const dbRunner: BundledDbRunner = {
        run: async (action) => {
          dbActions.push(action);
          if (action === "blocker") return { blocker: null };
          if (action === "restore") throw new Error("disk I/O error during restore");
          return { ok: true };
        },
      };
      const dialogErrors: Array<{ title: string; content: string }> = [];

      try {
        const pathService = yield* Path.Path;
        const overlay = yield* makeDesktopOverlayService({ dbRunner }).pipe(
          Effect.provideService(
            DesktopEnvironment.DesktopEnvironment,
            makeFakeEnvironment(baseDir, resourcesPath, pathService),
          ),
          Effect.provideService(ElectronDialog.ElectronDialog, makeFakeDialog(dialogErrors)),
        );

        const backend = {
          start: Effect.gen(function* () {
            startCalls += 1;
            const launch = yield* overlay.resolveLaunchOverride({
              bundledEntryPath:
                "/Applications/Velo.app/Contents/Resources/app.asar/apps/server/dist/bin.mjs",
              bundledArgs: [
                "/Applications/Velo.app/Contents/Resources/app.asar/apps/server/dist/bin.mjs",
                "--bootstrap-fd",
                "3",
              ],
            });
            if (launch.claimTrialExit) {
              yield* launch.claimTrialExit({ reason: "code 1", code: Option.some(1) });
            }
          }),
          stop: () => Effect.void,
          waitForReady: () => Effect.succeed(true),
        } as unknown as DesktopBackendInstance;

        yield* Effect.promise(() =>
          writeJsonFileAtomic(overlayRequestPath(baseDir, shell.shellBuildId), {
            schemaVersion: 1,
            requestId: "req-restore-fail-1",
            action: "activate",
            generationId: genId,
            releaseTag: "fleet-20261216-035000",
            requestedAt: "2026-12-16T03:50:00.000Z",
          }),
        );

        const watcherFiber = yield* Effect.forkChild(overlay.startWatcher(backend));
        const statusFile = overlayStatusPath(baseDir, shell.shellBuildId);
        yield* Effect.promise(() =>
          expect
            .poll(() => readJsonFileSync<MtalkOverlayStatus>(statusFile)?.state, { timeout: 2_000 })
            .toBe("failed"),
        );
        yield* Fiber.interrupt(watcherFiber);

        // Must NOT call `discard`, must keep `trial.json`, and must NOT restart backend on torn DB.
        expect(dbActions).toEqual(["blocker", "backup", "restore"]);
        expect(NodeFS.existsSync(overlayTrialPath(baseDir, shell.shellBuildId))).toBe(true);
        expect(startCalls).toBe(1);
        expect(dialogErrors.length).toBe(1);
      } finally {
        NodeFS.rmSync(tmp, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(NodePathService.layer)),
  );

  it.live(
    "returns false at boot and preserves backup when boot restore fails, and rolls back uncommitted trials even if current matches candidate",
    () =>
      Effect.gen(function* () {
        const tmp = makeTempDir("mtalk-desktop-overlay-boot-");
        const baseDir = NodePath.join(tmp, "home");
        const resourcesPath = NodePath.join(tmp, "resources");
        NodeFS.mkdirSync(baseDir, { recursive: true });
        NodeFS.mkdirSync(resourcesPath, { recursive: true });
        const shell = seedShellStamp(resourcesPath);
        const genId = "fleet-20261216-036000-uncommitted";
        seedOverlayGen(baseDir, shell, genId, "fleet-20261216-036000");

        // Simulate a crash right after swapping `current` to candidate, BEFORE `committedAt` was written.
        yield* Effect.promise(() =>
          swapSymlinkAtomic(`gen-${genId}`, overlayCurrentLinkPath(baseDir, shell.shellBuildId)),
        );
        yield* Effect.promise(() =>
          writeJsonFileAtomic(overlayTrialPath(baseDir, shell.shellBuildId), {
            schemaVersion: 1,
            trialId: "trial-uncommitted-1",
            requestId: "req-uncommitted-1",
            candidateId: genId,
            previousId: null,
            releaseTag: "fleet-20261216-036000",
            startedAt: "2026-12-16T03:60:00.000Z",
          }),
        );
        // Also plant another shell's dir with preserved backups AND one with only empty backup scaffolds.
        const otherShellBackup = NodePath.join(
          baseDir,
          "overlays",
          "old-shell-1234",
          "db-backup",
          "manifest-old.json",
        );
        NodeFS.mkdirSync(NodePath.dirname(otherShellBackup), { recursive: true });
        NodeFS.writeFileSync(otherShellBackup, "{}");

        const emptyOldShellDir = NodePath.join(baseDir, "overlays", "old-shell-empty");
        NodeFS.mkdirSync(
          NodePath.join(emptyOldShellDir, "db-backup", "statev2.sqlite", "runtime", "db-backup"),
          { recursive: true },
        );

        try {
          const pathService = yield* Path.Path;

          // First boot: restore fails -> reconcileAtBoot must return false, keep trial.json, never discard.
          const failedActions: Array<string> = [];
          const dialogErrors: Array<{ title: string; content: string }> = [];
          const overlayFail = yield* makeDesktopOverlayService({
            dbRunner: {
              run: async (action) => {
                failedActions.push(action);
                if (action === "pending") return { pending: false };
                if (action === "restore") throw new Error("boot restore I/O error");
                return { ok: true };
              },
            },
          }).pipe(
            Effect.provideService(
              DesktopEnvironment.DesktopEnvironment,
              makeFakeEnvironment(baseDir, resourcesPath, pathService),
            ),
            Effect.provideService(ElectronDialog.ElectronDialog, makeFakeDialog(dialogErrors)),
          );

          const okAfterFail = yield* overlayFail.reconcileAtBoot;
          expect(okAfterFail).toBe(false);
          expect(failedActions).toEqual(["pending", "restore"]);
          expect(NodeFS.existsSync(overlayTrialPath(baseDir, shell.shellBuildId))).toBe(true);
          expect(dialogErrors.length).toBe(1);
          // Once recoveryBlocked is set, revertToBundled must refuse to proceed.
          expect(yield* overlayFail.revertToBundled()).toBe(false);

          // Second boot: even with `committedAt` set, a throwing `pending` probe must fail closed into restore.
          yield* Effect.promise(() =>
            writeJsonFileAtomic(overlayTrialPath(baseDir, shell.shellBuildId), {
              schemaVersion: 1,
              trialId: "trial-uncommitted-1",
              requestId: "req-uncommitted-1",
              candidateId: genId,
              previousId: null,
              releaseTag: "fleet-20261216-036000",
              startedAt: "2026-12-16T03:60:00.000Z",
              committedAt: "2026-12-16T03:60:05.000Z",
            }),
          );
          const recoverActions: Array<string> = [];
          const overlayRecover = yield* makeDesktopOverlayService({
            dbRunner: {
              run: async (action) => {
                recoverActions.push(action);
                if (action === "pending") throw new Error("pending probe error");
                return { ok: true };
              },
            },
          }).pipe(
            Effect.provideService(
              DesktopEnvironment.DesktopEnvironment,
              makeFakeEnvironment(baseDir, resourcesPath, pathService),
            ),
            Effect.provideService(ElectronDialog.ElectronDialog, makeFakeDialog([])),
          );

          const okAfterRecover = yield* overlayRecover.reconcileAtBoot;
          expect(okAfterRecover).toBe(true);
          expect(recoverActions).toEqual(["pending", "restore", "discard"]);
          expect(overlayRecover.isOverlayActive()).toBe(false);
          expect(NodeFS.existsSync(overlayTrialPath(baseDir, shell.shellBuildId))).toBe(false);
          expect(NodeFS.existsSync(otherShellBackup)).toBe(true);
          expect(NodeFS.existsSync(emptyOldShellDir)).toBe(false);

          // Corrupt `trial.json` on boot must fail closed (return false, skip prune, keep backups).
          NodeFS.writeFileSync(overlayTrialPath(baseDir, shell.shellBuildId), "{corrupt json");
          const corruptActions: Array<string> = [];
          const corruptDialogs: Array<{ title: string; content: string }> = [];
          const overlayCorrupt = yield* makeDesktopOverlayService({
            dbRunner: {
              run: async (action) => {
                corruptActions.push(action);
                return { ok: true };
              },
            },
          }).pipe(
            Effect.provideService(
              DesktopEnvironment.DesktopEnvironment,
              makeFakeEnvironment(baseDir, resourcesPath, pathService),
            ),
            Effect.provideService(ElectronDialog.ElectronDialog, makeFakeDialog(corruptDialogs)),
          );
          expect(yield* overlayCorrupt.reconcileAtBoot).toBe(false);
          expect(corruptActions).toEqual([]);
          expect(corruptDialogs.length).toBe(1);
          expect(NodeFS.existsSync(otherShellBackup)).toBe(true);

          // Path-traversal `trialId` in `trial.json` must also fail closed before calling dbRunner.
          yield* Effect.promise(() =>
            writeJsonFileAtomic(overlayTrialPath(baseDir, shell.shellBuildId), {
              schemaVersion: 1,
              trialId: "../../escape",
              requestId: "req-evil",
              candidateId: genId,
              previousId: null,
              releaseTag: "fleet-20261216-036000",
              startedAt: "2026-12-16T03:60:00.000Z",
            }),
          );
          const evilActions: Array<string> = [];
          const overlayEvil = yield* makeDesktopOverlayService({
            dbRunner: {
              run: async (action) => {
                evilActions.push(action);
                return { ok: true };
              },
            },
          }).pipe(
            Effect.provideService(
              DesktopEnvironment.DesktopEnvironment,
              makeFakeEnvironment(baseDir, resourcesPath, pathService),
            ),
            Effect.provideService(ElectronDialog.ElectronDialog, makeFakeDialog([])),
          );
          expect(yield* overlayEvil.reconcileAtBoot).toBe(false);
          expect(evilActions).toEqual([]);
        } finally {
          NodeFS.rmSync(tmp, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodePathService.layer)),
  );

  it.live("restores overlay and shows dialog if reverting to bundled exits 76", () =>
    Effect.gen(function* () {
      const tmp = makeTempDir("mtalk-desktop-overlay-revert76-");
      const baseDir = NodePath.join(tmp, "home");
      const resourcesPath = NodePath.join(tmp, "resources");
      NodeFS.mkdirSync(baseDir, { recursive: true });
      NodeFS.mkdirSync(resourcesPath, { recursive: true });
      const shell = seedShellStamp(resourcesPath);
      const genId = "fleet-20261216-040000-mig";
      seedOverlayGen(baseDir, shell, genId, "fleet-20261216-040000");
      yield* Effect.promise(() =>
        swapSymlinkAtomic(`gen-${genId}`, overlayCurrentLinkPath(baseDir, shell.shellBuildId)),
      );

      const dialogErrors: Array<{ title: string; content: string }> = [];

      try {
        const pathService = yield* Path.Path;
        const overlay = yield* makeDesktopOverlayService({
          dbRunner: { run: async () => ({ ok: true }) },
        }).pipe(
          Effect.provideService(
            DesktopEnvironment.DesktopEnvironment,
            makeFakeEnvironment(baseDir, resourcesPath, pathService),
          ),
          Effect.provideService(ElectronDialog.ElectronDialog, makeFakeDialog(dialogErrors)),
        );

        expect(overlay.isOverlayActive()).toBe(true);

        const backend = {
          start: Effect.gen(function* () {
            const launch = yield* overlay.resolveLaunchOverride({
              bundledEntryPath:
                "/Applications/Velo.app/Contents/Resources/app.asar/apps/server/dist/bin.mjs",
              bundledArgs: [
                "/Applications/Velo.app/Contents/Resources/app.asar/apps/server/dist/bin.mjs",
                "--bootstrap-fd",
                "3",
              ],
            });
            if (launch.claimTrialExit) {
              yield* launch.claimTrialExit({
                reason: "incompatible database",
                code: Option.some(76),
              });
            }
          }),
          stop: () => Effect.void,
          waitForReady: () => Effect.never,
        } as unknown as DesktopBackendInstance;

        const reverted = yield* overlay.revertToBundled({ backend });
        expect(reverted).toBe(false);
        expect(overlay.isOverlayActive()).toBe(true);
        expect(dialogErrors.length).toBe(1);
      } finally {
        NodeFS.rmSync(tmp, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(NodePathService.layer)),
  );

  it("renders direct CLI shim that pins service/__overlay-db and service-managed homes to bundled", () => {
    const shim = renderCliShim({
      target: {
        kind: "direct",
        executable: "/Applications/Velo.app/Contents/MacOS/Velo",
        entry: "/Applications/Velo.app/Contents/Resources/app.asar/apps/server/dist/bin.mjs",
        overlay: {
          shellBuildId: "abcd1234ef567890",
          asarRoot: "/Applications/Velo.app/Contents/Resources/app.asar",
          hookPath:
            "/Applications/Velo.app/Contents/Resources/app.asar/apps/desktop/dist-electron/mtalk/overlayHook.cjs",
        },
      },
      shimPath: "/Users/test/.velo/bin/velo",
      t3Home: "/Users/test/.velo",
    });
    expect(shim).toContain("service|__overlay-db");
    // A launch agent still registered under the former label owns its home too.
    expect(shim).toContain(`for _ov_label in com.markwai.velo.service ${LEGACY_LAUNCHD_LABEL}; do`);
    expect(shim).toContain("$HOME/Library/LaunchAgents/$_ov_label.plist");
    expect(shim).toContain("mtalk-build-info.json");
    expect(shim).toContain("abcd1234ef567890");
    expect(shim).toContain("/overlays/abcd1234ef567890/current");
    expect(shim).toContain("--require");
    expect(shim).toContain("mtalk/overlayHook.cjs");
  });

  it.live(
    "recovers orphaned claimed requests without replacing newer requests and honors recent-gen prune grace",
    () =>
      Effect.gen(function* () {
        const tmp = makeTempDir("mtalk-desktop-overlay-claim-");
        const baseDir = NodePath.join(tmp, "home");
        const resourcesPath = NodePath.join(tmp, "resources");
        NodeFS.mkdirSync(baseDir, { recursive: true });
        NodeFS.mkdirSync(resourcesPath, { recursive: true });
        const shell = seedShellStamp(resourcesPath);
        const shellDir = NodePath.join(baseDir, "overlays", shell.shellBuildId);

        const activeGen = "fleet-20261216-050000-active";
        const oldGen1 = "fleet-20261216-040000-old1";
        const oldGen2 = "fleet-20261216-041000-old2";
        const oldGen3 = "fleet-20261216-042000-old3";
        const recentUnrefGen = "fleet-20261216-051000-recent";
        const activeDir = seedOverlayGen(baseDir, shell, activeGen, "fleet-20261216-050000");
        const oldDir1 = seedOverlayGen(baseDir, shell, oldGen1, "fleet-20261216-040000");
        const oldDir2 = seedOverlayGen(baseDir, shell, oldGen2, "fleet-20261216-041000");
        const oldDir3 = seedOverlayGen(baseDir, shell, oldGen3, "fleet-20261216-042000");
        const recentDir = seedOverlayGen(baseDir, shell, recentUnrefGen, "fleet-20261216-051000");
        yield* Effect.promise(() =>
          swapSymlinkAtomic(
            `gen-${activeGen}`,
            overlayCurrentLinkPath(baseDir, shell.shellBuildId),
          ),
        );

        // Age the three older generations past the 10-minute grace window with distinct mtimes.
        const hourAgo = (yield* Clock.currentTimeMillis) / 1000 - 3600;
        NodeFS.utimesSync(oldDir1, hourAgo - 300, hourAgo - 300);
        NodeFS.utimesSync(oldDir2, hourAgo - 200, hourAgo - 200);
        NodeFS.utimesSync(oldDir3, hourAgo - 100, hourAgo - 100);
        NodeFS.utimesSync(activeDir, hourAgo, hourAgo);

        // Plant two orphan claimed requests with different mtimes and no `request.json`.
        const olderClaim = NodePath.join(shellDir, "request.claimed-111-aaaa.json");
        const newerClaim = NodePath.join(shellDir, "request.claimed-222-bbbb.json");
        yield* Effect.promise(() =>
          writeJsonFileAtomic(olderClaim, {
            schemaVersion: 1,
            requestId: "req-orphan-older",
            action: "activate",
            generationId: oldGen3,
            releaseTag: "fleet-20261216-042000",
            requestedAt: "2026-12-16T04:20:00.000Z",
          }),
        );
        // `newerClaim` references `oldGen3` (so keepGenerationIds = {activeGen, oldGen3} -> maxExtras = 0).
        // That guarantees `recentDir` ONLY survives because of the 10-minute prune grace window.
        yield* Effect.promise(() =>
          writeJsonFileAtomic(newerClaim, {
            schemaVersion: 1,
            requestId: "req-orphan-newer",
            action: "activate",
            generationId: oldGen3,
            releaseTag: "fleet-20261216-042000",
            requestedAt: "2026-12-16T04:20:00.000Z",
          }),
        );
        NodeFS.utimesSync(olderClaim, hourAgo - 60, hourAgo - 60);
        NodeFS.utimesSync(newerClaim, hourAgo - 10, hourAgo - 10);

        try {
          const pathService = yield* Path.Path;
          const overlay = yield* makeDesktopOverlayService({
            dbRunner: { run: async () => ({ ok: true }) },
          }).pipe(
            Effect.provideService(
              DesktopEnvironment.DesktopEnvironment,
              makeFakeEnvironment(baseDir, resourcesPath, pathService),
            ),
            Effect.provideService(ElectronDialog.ElectronDialog, makeFakeDialog([])),
          );

          expect(yield* overlay.reconcileAtBoot).toBe(true);
          // Newest orphan claim wins recovery; both claim files are cleaned up.
          expect(
            readJsonFileSync<{ readonly requestId?: string }>(
              overlayRequestPath(baseDir, shell.shellBuildId),
            )?.requestId,
          ).toBe("req-orphan-newer");
          expect(NodeFS.existsSync(olderClaim)).toBe(false);
          expect(NodeFS.existsSync(newerClaim)).toBe(false);

          // Active gen and recent unreferenced gen survive; oldest aged gen is pruned.
          expect(NodeFS.existsSync(activeDir)).toBe(true);
          expect(NodeFS.existsSync(recentDir)).toBe(true);
          expect(NodeFS.existsSync(oldDir1)).toBe(false);

          // Second boot: if a newer `request.json` already exists, an orphan claim must NOT overwrite it.
          yield* Effect.promise(() =>
            writeJsonFileAtomic(overlayRequestPath(baseDir, shell.shellBuildId), {
              schemaVersion: 1,
              requestId: "req-live-newer",
              action: "activate",
              generationId: activeGen,
              releaseTag: "fleet-20261216-050000",
              requestedAt: "2026-12-16T05:20:00.000Z",
            }),
          );
          const staleClaim = NodePath.join(shellDir, "request.claimed-333-cccc.json");
          yield* Effect.promise(() =>
            writeJsonFileAtomic(staleClaim, {
              schemaVersion: 1,
              requestId: "req-stale-orphan",
              action: "activate",
              generationId: oldGen3,
              releaseTag: "fleet-20261216-042000",
              requestedAt: "2026-12-16T04:20:00.000Z",
            }),
          );

          const overlay2 = yield* makeDesktopOverlayService({
            dbRunner: { run: async () => ({ ok: true }) },
          }).pipe(
            Effect.provideService(
              DesktopEnvironment.DesktopEnvironment,
              makeFakeEnvironment(baseDir, resourcesPath, pathService),
            ),
            Effect.provideService(ElectronDialog.ElectronDialog, makeFakeDialog([])),
          );
          expect(yield* overlay2.reconcileAtBoot).toBe(true);
          expect(
            readJsonFileSync<{ readonly requestId?: string }>(
              overlayRequestPath(baseDir, shell.shellBuildId),
            )?.requestId,
          ).toBe("req-live-newer");
          expect(NodeFS.existsSync(staleClaim)).toBe(false);
        } finally {
          NodeFS.rmSync(tmp, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodePathService.layer)),
  );
});
