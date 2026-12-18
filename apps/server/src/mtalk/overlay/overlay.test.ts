// oxlint-disable effecttsgo/node-builtin-import -- Test fixtures inspect real SQLite files, symlinks, and tarballs on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  computeShellBuildId,
  hasOverlayDatabaseBackupsSync,
  isLaunchdServiceManagedHome,
  MTALK_LAUNCHD_SERVICE_LABEL,
  MTALK_OVERLAY_META_FILE,
  MTALK_OVERLAY_SUPERVISED_ENV,
  MTALK_OVERLAY_SUPERVISOR_PID_ENV,
  MTALK_OVERLAY_TRIAL_DIR_ENV,
  MTALK_OVERLAY_TRIAL_ID_ENV,
  MTALK_TRIAL_DB_FILES,
  overlayCurrentLinkPath,
  overlayDbBackupRoot,
  overlayRequestPath,
  overlayShellRoot,
  overlayTrialSignalPath,
  readJsonFileSync,
  resolveActiveOverlaySync,
  swapSymlinkAtomic,
  writeJsonFileAtomic,
  type MtalkOverlayRequest,
} from "@t3tools/shared/mtalk/overlay";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import { ServiceLauncherClient } from "../../cloud/serviceLauncherClient.ts";
import { planMtalkUpdateTier } from "../remote/MtalkUpdateService.ts";
import { countActiveAgentTurnsFromFile, probeActiveAgentTurnsFromFile } from "./activeWork.ts";
import {
  backupOverlayDatabasesOnce,
  discardOverlayDatabases,
  overlayDatabaseBackupBlocker,
  overlayDatabaseRestorePending,
  pruneOrphanedOverlayBackups,
  restoreOverlayDatabases,
} from "./DatabaseTrial.ts";
import { stageOverlayFromDirectory, stageOverlayFromTarball } from "./extract.ts";
import { wrapServiceLauncherClient } from "./OverlayTrialClient.ts";

function makeTempDir(prefix: string): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
}

function setTrialProcessEnv(signalsDir: string, trialId: string): void {
  process.env[MTALK_OVERLAY_TRIAL_DIR_ENV] = signalsDir;
  process.env[MTALK_OVERLAY_TRIAL_ID_ENV] = trialId;
}

function readTrialProcessEnv(): {
  readonly dir: string | undefined;
  readonly id: string | undefined;
} {
  return {
    dir: process.env[MTALK_OVERLAY_TRIAL_DIR_ENV],
    id: process.env[MTALK_OVERLAY_TRIAL_ID_ENV],
  };
}

function clearTrialProcessEnv(): void {
  delete process.env[MTALK_OVERLAY_TRIAL_DIR_ENV];
  delete process.env[MTALK_OVERLAY_TRIAL_ID_ENV];
}

function createWalDatabase(dbPath: string, initialValue: string): void {
  NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);");
    db.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('state', ?)").run(initialValue);
  } finally {
    db.close();
  }
}

function readWalDatabaseValue(dbPath: string): string | null {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT v FROM kv WHERE k = 'state'").get() as
      | { readonly v?: string }
      | undefined;
    return row?.v ?? null;
  } finally {
    db.close();
  }
}

describe("Velo split-updater overlay core", () => {
  it("snapshots, mutates, and restores all 4 WAL SQLite databases without touching server-owner.sqlite", async () => {
    const baseDir = makeTempDir("mtalk-db-trial-");
    const userData = NodePath.join(baseDir, "userdata");
    const shellBuildId = "abcd1234ef567890";
    const trialId = "trial-1";
    try {
      for (const name of MTALK_TRIAL_DB_FILES) {
        createWalDatabase(NodePath.join(userData, name), `before-${name}`);
      }
      const ownerDb = NodePath.join(userData, "server-owner.sqlite");
      createWalDatabase(ownerDb, "owner-live");

      const blocker = await overlayDatabaseBackupBlocker(baseDir, shellBuildId);
      expect(blocker).toBeUndefined();

      await backupOverlayDatabasesOnce(baseDir, shellBuildId, trialId);
      expect(await overlayDatabaseRestorePending(baseDir, shellBuildId, trialId)).toBe(false);

      // Mutate all 4 databases + owner DB as if a failing candidate migrated them.
      for (const name of MTALK_TRIAL_DB_FILES) {
        createWalDatabase(NodePath.join(userData, name), `mutated-${name}`);
      }
      createWalDatabase(ownerDb, "owner-mutated");

      await restoreOverlayDatabases(baseDir, shellBuildId, trialId);
      expect(await overlayDatabaseRestorePending(baseDir, shellBuildId, trialId)).toBe(true);

      for (const name of MTALK_TRIAL_DB_FILES) {
        expect(readWalDatabaseValue(NodePath.join(userData, name))).toBe(`before-${name}`);
      }
      // server-owner.sqlite must never be overwritten by overlay rollback.
      expect(readWalDatabaseValue(ownerDb)).toBe("owner-mutated");

      await discardOverlayDatabases(baseDir, shellBuildId, trialId);
      expect(await overlayDatabaseRestorePending(baseDir, shellBuildId, trialId)).toBe(false);
      // Discard must remove empty scaffold folders so boot prune and old-shell pruning do not see stale dirs.
      expect(hasOverlayDatabaseBackupsSync(overlayShellRoot(baseDir, shellBuildId))).toBe(false);
      expect(NodeFS.existsSync(overlayDbBackupRoot(baseDir, shellBuildId))).toBe(false);

      // Verify `pruneOrphanedOverlayBackups` removes orphans in `runtime/db-backup` while preserving `keepTrialId`.
      await backupOverlayDatabasesOnce(baseDir, shellBuildId, "trial-orphan");
      await backupOverlayDatabasesOnce(baseDir, shellBuildId, "trial-keep");
      const orphanDir = NodePath.join(
        overlayDbBackupRoot(baseDir, shellBuildId),
        MTALK_TRIAL_DB_FILES[0],
        "runtime",
        "db-backup",
        "trial-orphan",
      );
      const keepDir = NodePath.join(
        overlayDbBackupRoot(baseDir, shellBuildId),
        MTALK_TRIAL_DB_FILES[0],
        "runtime",
        "db-backup",
        "trial-keep",
      );
      expect(NodeFS.existsSync(orphanDir)).toBe(true);
      expect(NodeFS.existsSync(keepDir)).toBe(true);
      await pruneOrphanedOverlayBackups(baseDir, shellBuildId, "trial-keep");
      expect(NodeFS.existsSync(orphanDir)).toBe(false);
      expect(NodeFS.existsSync(keepDir)).toBe(true);

      // Unsafe path-traversal trialId must be rejected before touching disk.
      await expect(restoreOverlayDatabases(baseDir, shellBuildId, "../escape")).rejects.toThrow(
        /Invalid overlay trialId/i,
      );

      // A tampered manifest (empty list or mismatched trialId) must NEVER delete live DBs,
      // even for a DB that has no backup directory on disk.
      const keepManifestPath = NodePath.join(
        overlayDbBackupRoot(baseDir, shellBuildId),
        "manifest-trial-keep.json",
      );
      await writeJsonFileAtomic(keepManifestPath, {
        schemaVersion: 1,
        trialId: "trial-keep",
        existingDatabases: [],
      });
      await restoreOverlayDatabases(baseDir, shellBuildId, "trial-keep");
      expect(NodeFS.existsSync(NodePath.join(userData, MTALK_TRIAL_DB_FILES[0]))).toBe(true);

      const secondDb = MTALK_TRIAL_DB_FILES[1];
      NodeFS.rmSync(
        NodePath.join(
          overlayDbBackupRoot(baseDir, shellBuildId),
          secondDb,
          "runtime",
          "db-backup",
          "trial-keep",
        ),
        { recursive: true, force: true },
      );
      await writeJsonFileAtomic(keepManifestPath, {
        schemaVersion: 1,
        trialId: "trial-wrong",
        existingDatabases: [],
      });
      await restoreOverlayDatabases(baseDir, shellBuildId, "trial-keep");
      expect(NodeFS.existsSync(NodePath.join(userData, secondDb))).toBe(true);
    } finally {
      NodeFS.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("ignores leftover service-state.json when LaunchAgent plist is absent and matches installed plist home", () => {
    const tmp = makeTempDir("mtalk-service-managed-");
    const homeDir = NodePath.join(tmp, "user");
    const baseDir = NodePath.join(homeDir, ".mtalk");
    NodeFS.mkdirSync(NodePath.join(baseDir, "runtime"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(baseDir, "runtime", "service-state.json"), "{}");
    try {
      expect(isLaunchdServiceManagedHome(baseDir, homeDir)).toBe(false);

      const plistPath = NodePath.join(
        homeDir,
        "Library",
        "LaunchAgents",
        `${MTALK_LAUNCHD_SERVICE_LABEL}.plist`,
      );
      NodeFS.mkdirSync(NodePath.dirname(plistPath), { recursive: true });
      NodeFS.writeFileSync(
        plistPath,
        `<plist><dict><key>EnvironmentVariables</key><dict><key>T3CODE_HOME</key><string>${baseDir}</string></dict></dict></plist>`,
      );
      expect(isLaunchdServiceManagedHome(baseDir, homeDir)).toBe(true);
      expect(isLaunchdServiceManagedHome(NodePath.join(homeDir, ".mtalk-other"), homeDir)).toBe(
        false,
      );
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("uses VELO_HOME before compatibility keys in a launch agent plist", () => {
    const tmp = makeTempDir("velo-service-managed-");
    const homeDir = NodePath.join(tmp, "user");
    const veloHome = NodePath.join(homeDir, ".velo");
    const legacyHome = NodePath.join(homeDir, ".mtalk");
    const plistPath = NodePath.join(
      homeDir,
      "Library",
      "LaunchAgents",
      `${MTALK_LAUNCHD_SERVICE_LABEL}.plist`,
    );
    NodeFS.mkdirSync(NodePath.dirname(plistPath), { recursive: true });
    try {
      NodeFS.writeFileSync(
        plistPath,
        `<plist><dict><key>EnvironmentVariables</key><dict><key>T3CODE_HOME</key><string>${legacyHome}</string><key>VELO_HOME</key><string>${veloHome}</string></dict></dict></plist>`,
      );
      expect(isLaunchdServiceManagedHome(veloHome, homeDir)).toBe(true);
      expect(isLaunchdServiceManagedHome(legacyHome, homeDir)).toBe(false);
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("stages local overlay dir, strips .map files, hardlinks previous hashed assets, and resolves active overlay", async () => {
    const baseDir = makeTempDir("mtalk-stage-local-");
    const shellStamp = {
      releaseTag: "fleet-20261216-010000",
      commit: "1111111",
      builtAt: "2026-12-16T01:00:00.000Z",
      shellCompatHash: "compat-aaa",
      nativeRuntimeHash: "native-bbb",
    };
    const shellBuildId = computeShellBuildId(shellStamp)!;
    try {
      // Seed a fake bundled client dir (simulating app.asar) for first-overlay predecessor asset copy.
      const bundledClient = NodePath.join(baseDir, "bundled-client");
      NodeFS.mkdirSync(NodePath.join(bundledClient, "assets"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(bundledClient, "assets", "bundled-11223344.js"),
        "export const bundled = true;",
      );
      NodeFS.writeFileSync(
        NodePath.join(bundledClient, "assets", "chunk-12345678.js"),
        "export const v = 0;",
      );

      // Seed a previous active generation with a hashed asset and an unhashed file.
      const prevSrc = NodePath.join(baseDir, "src-prev");
      NodeFS.mkdirSync(NodePath.join(prevSrc, "client", "assets"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(prevSrc, "bin.mjs"), "console.log('prev');\n");
      NodeFS.writeFileSync(NodePath.join(prevSrc, "client", "index.html"), "<html>prev</html>");
      NodeFS.writeFileSync(
        NodePath.join(prevSrc, "client", "assets", "chunk-12345678.js"),
        "export const v = 1;",
      );
      NodeFS.writeFileSync(
        NodePath.join(prevSrc, "client", "assets", "unhashed.txt"),
        "do not carry",
      );
      const prev = await stageOverlayFromDirectory({
        baseDir,
        shellBuildId,
        sourceDir: prevSrc,
        bundledClientDir: bundledClient,
        meta: {
          releaseTag: "fleet-20261216-020000",
          commit: "2222222",
          builtAt: "2026-12-16T02:00:00.000Z",
          appCodeBuildId: "build-prev-0001",
          shellBuildId,
          shellCompatHash: "compat-aaa",
          nativeRuntimeHash: "native-bbb",
          source: "local",
        },
      });
      // First overlay (no `current` symlink yet) must carry bundled hashed chunks without overwriting its own.
      expect(
        NodeFS.existsSync(
          NodePath.join(prev.generationDir, "client", "assets", "bundled-11223344.js"),
        ),
      ).toBe(true);
      expect(
        NodeFS.readFileSync(
          NodePath.join(prev.generationDir, "client", "assets", "chunk-12345678.js"),
          "utf8",
        ),
      ).toBe("export const v = 1;");
      await swapSymlinkAtomic(
        `gen-${prev.generationId}`,
        overlayCurrentLinkPath(baseDir, shellBuildId),
      );

      // Stage a newer generation containing a .map file that must be stripped.
      const nextSrc = NodePath.join(baseDir, "src-next");
      NodeFS.mkdirSync(NodePath.join(nextSrc, "client", "assets"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(nextSrc, "bin.mjs"), "console.log('next');\n");
      NodeFS.writeFileSync(NodePath.join(nextSrc, "bin.mjs.map"), "{}");
      NodeFS.writeFileSync(NodePath.join(nextSrc, "client", "index.html"), "<html>next</html>");
      NodeFS.writeFileSync(
        NodePath.join(nextSrc, "client", "assets", "chunk-87654321.js"),
        "export const v = 2;",
      );

      const next = await stageOverlayFromDirectory({
        baseDir,
        shellBuildId,
        sourceDir: nextSrc,
        meta: {
          releaseTag: "fleet-20261216-030000",
          commit: "3333333",
          builtAt: "2026-12-16T03:00:00.000Z",
          appCodeBuildId: "build-next-0002",
          shellBuildId,
          shellCompatHash: "compat-aaa",
          nativeRuntimeHash: "native-bbb",
          source: "local",
        },
      });

      expect(NodeFS.existsSync(NodePath.join(next.generationDir, "bin.mjs.map"))).toBe(false);
      // Previous hashed asset carried forward; unhashed file and transitive bundled chunk not copied.
      expect(
        NodeFS.existsSync(
          NodePath.join(next.generationDir, "client", "assets", "chunk-12345678.js"),
        ),
      ).toBe(true);
      expect(
        NodeFS.existsSync(
          NodePath.join(next.generationDir, "client", "assets", "bundled-11223344.js"),
        ),
      ).toBe(false);
      expect(
        NodeFS.existsSync(NodePath.join(next.generationDir, "client", "assets", "unhashed.txt")),
      ).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(next.generationDir, MTALK_OVERLAY_META_FILE))).toBe(
        true,
      );

      const req = readJsonFileSync<MtalkOverlayRequest>(overlayRequestPath(baseDir, shellBuildId));
      expect(req?.action).toBe("activate");
      expect(req?.generationId).toBe(next.generationId);

      await swapSymlinkAtomic(
        `gen-${next.generationId}`,
        overlayCurrentLinkPath(baseDir, shellBuildId),
      );
      const active = resolveActiveOverlaySync({ baseDir, shellStamp });
      expect(active?.meta.releaseTag).toBe("fleet-20261216-030000");

      // Re-staging the active generation creates a non-colliding directory without deleting the live one.
      const restaged = await stageOverlayFromDirectory({
        baseDir,
        shellBuildId,
        sourceDir: nextSrc,
        meta: {
          releaseTag: "fleet-20261216-030000",
          commit: "3333333",
          builtAt: "2026-12-16T03:00:00.000Z",
          appCodeBuildId: "build-next-0002",
          shellBuildId,
          shellCompatHash: "compat-aaa",
          nativeRuntimeHash: "native-bbb",
          source: "local",
        },
      });
      expect(restaged.generationId).not.toBe(next.generationId);
      expect(NodeFS.existsSync(NodePath.join(next.generationDir, "bin.mjs"))).toBe(true);
      // Only immediate predecessor's own assets carry forward (NOT transitive gen-1 assets).
      expect(
        NodeFS.existsSync(
          NodePath.join(restaged.generationDir, "client", "assets", "chunk-87654321.js"),
        ),
      ).toBe(true);
      expect(
        NodeFS.existsSync(
          NodePath.join(restaged.generationDir, "client", "assets", "chunk-12345678.js"),
        ),
      ).toBe(false);

      // A newer shell with a different buildId ignores the old shell's overlay automatically.
      const newerShell = resolveActiveOverlaySync({
        baseDir,
        shellStamp: { ...shellStamp, commit: "9999999", builtAt: "2026-12-17T00:00:00.000Z" },
      });
      expect(newerShell).toBeNull();
    } finally {
      NodeFS.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("rejects tarballs containing symlinks during extraction", async () => {
    const baseDir = makeTempDir("mtalk-tar-symlink-");
    try {
      const payload = NodePath.join(baseDir, "payload");
      NodeFS.mkdirSync(NodePath.join(payload, "client"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(payload, "bin.mjs"), "console.log('ok');");
      NodeFS.writeFileSync(NodePath.join(payload, "client", "index.html"), "<html></html>");
      NodeFS.symlinkSync("/etc/hosts", NodePath.join(payload, "client", "evil-link"));

      const tarPath = NodePath.join(baseDir, "bad.tar.gz");
      NodeChildProcess.execFileSync("/usr/bin/tar", ["-czf", tarPath, "-C", payload, "."]);

      await expect(
        stageOverlayFromTarball({
          baseDir,
          shellBuildId: "deadbeef12345678",
          tarballPath: tarPath,
          meta: {
            releaseTag: "fleet-20261216-040000",
            commit: "4444444",
            builtAt: "2026-12-16T04:00:00.000Z",
            appCodeBuildId: "bad-0001",
            shellBuildId: "deadbeef12345678",
            shellCompatHash: "compat-aaa",
            nativeRuntimeHash: "native-bbb",
            source: "release",
          },
        }),
      ).rejects.toThrow(/disallowed link/i);
    } finally {
      NodeFS.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("plans app-code vs full-shell tiers cleanly based on compat hashes and overlay support", () => {
    const manifest = {
      schemaVersion: 1 as const,
      releaseTag: "fleet-20261216-050000",
      commit: "5555555",
      builtAt: "2026-12-16T05:00:00.000Z",
      arch: "arm64",
      platform: "darwin" as const,
      shellCompatHash: "compat-1",
      nativeRuntimeHash: "native-1",
      appCode: { assetName: "Velo-appcode-arm64.tar.gz", sha256: "a".repeat(64), sizeBytes: 100 },
      fullApp: { assetName: "Velo-macos-arm64.tar.gz", sha256: "b".repeat(64), sizeBytes: 200 },
    };
    const baseCurrent = {
      arch: "arm64",
      platform: "darwin",
      shellBuildId: "1234567890abcdef",
      shellCompatHash: "compat-1",
      nativeRuntimeHash: "native-1",
      overlaySupported: true,
    };

    expect(
      planMtalkUpdateTier({
        current: baseCurrent,
        updateAvailable: false,
        manifest,
        hasAppCodeAsset: true,
      }),
    ).toBe("none");
    expect(
      planMtalkUpdateTier({
        current: baseCurrent,
        updateAvailable: true,
        manifest,
        hasAppCodeAsset: true,
      }),
    ).toBe("app-code");
    expect(
      planMtalkUpdateTier({
        current: { ...baseCurrent, shellCompatHash: "compat-old" },
        updateAvailable: true,
        manifest,
        hasAppCodeAsset: true,
      }),
    ).toBe("full-shell");
    expect(
      planMtalkUpdateTier({
        current: { ...baseCurrent, overlaySupported: false },
        updateAvailable: true,
        manifest,
        hasAppCodeAsset: true,
      }),
    ).toBe("full-shell");
    expect(
      planMtalkUpdateTier({
        current: baseCurrent,
        updateAvailable: true,
        manifest: null,
        hasAppCodeAsset: false,
      }),
    ).toBe("full-shell");
  });

  it("counts executing runs and pending background tasks, and fails closed on corrupt DB", () => {
    const tmp = makeTempDir("mtalk-active-turns-");
    const dbPath = NodePath.join(tmp, "statev2.sqlite");
    const corruptPath = NodePath.join(tmp, "corrupt.sqlite");
    try {
      const db = new NodeSqlite.DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE orchestration_v2_projection_runs (id TEXT PRIMARY KEY, status TEXT NOT NULL);
        CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT);
        CREATE TABLE orchestration_v2_projection_provider_threads (thread_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL);
        INSERT INTO orchestration_v2_projection_runs VALUES
          ('r1', 'running'),
          ('r2', 'preparing'),
          ('r3', 'waiting'),
          ('r4', 'completed');
        INSERT INTO orchestration_v2_projection_threads VALUES ('t1', NULL);
        INSERT INTO orchestration_v2_projection_provider_threads VALUES (
          't1',
          '{"pendingBackgroundTasks":[{"kind":"background_task","awaited":1}]}'
        );
      `);
      db.close();
      expect(countActiveAgentTurnsFromFile(dbPath)).toBe(3);

      NodeFS.writeFileSync(corruptPath, "not a sqlite file");
      const corruptProbe = probeActiveAgentTurnsFromFile(corruptPath);
      expect(corruptProbe.ok).toBe(false);
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.live(
    "OverlayTrialClient parks prepareTrial until Electron writes committed, writes acked, and scrubs trial env",
    () =>
      Effect.gen(function* () {
        const signalsDir = makeTempDir("mtalk-trial-gate-");
        const trialId = "trial-commit-1";
        const innerLayer = Layer.succeed(
          ServiceLauncherClient,
          ServiceLauncherClient.of({
            managed: false,
            protocol: undefined,
            requestUpdate: () => Effect.die("unused"),
            // oxlint-disable-next-line effecttsgo/effect-succeed-with-undefined -- Interface returns ServerSelfUpdateOutcome | undefined.
            prepareTrial: () => Effect.succeed(undefined),
          }),
        );
        const wrapped = wrapServiceLauncherClient(innerLayer);

        setTrialProcessEnv(signalsDir, trialId);

        try {
          const result = yield* Effect.gen(function* () {
            const client = yield* ServiceLauncherClient;
            const fiber = yield* Effect.forkChild(client.prepareTrial({ baseDir: signalsDir }));

            const preparedPath = overlayTrialSignalPath(signalsDir, "prepared", trialId);
            yield* Effect.promise(() =>
              expect.poll(() => NodeFS.existsSync(preparedPath), { timeout: 2_000 }).toBe(true),
            );

            yield* Effect.promise(() =>
              writeJsonFileAtomic(overlayTrialSignalPath(signalsDir, "committed", trialId), {
                trialId,
              }),
            );
            return yield* Fiber.join(fiber);
          }).pipe(
            Effect.provide(wrapped),
            Effect.provideService(HostProcess.Environment, {
              [MTALK_OVERLAY_SUPERVISED_ENV]: "1",
              [MTALK_OVERLAY_SUPERVISOR_PID_ENV]: String(process.ppid),
              [MTALK_OVERLAY_TRIAL_DIR_ENV]: signalsDir,
              [MTALK_OVERLAY_TRIAL_ID_ENV]: trialId,
            }),
          );

          expect(result).toBeUndefined();
          expect(NodeFS.existsSync(overlayTrialSignalPath(signalsDir, "acked", trialId))).toBe(
            true,
          );
          expect(readTrialProcessEnv()).toEqual({ dir: undefined, id: undefined });

          // Missing or mismatched supervisor PID must fail closed and fall through to `base`.
          const unverifiedResult = yield* Effect.gen(function* () {
            const client = yield* ServiceLauncherClient;
            return yield* client.prepareTrial({ baseDir: signalsDir });
          }).pipe(
            Effect.provide(wrapped),
            Effect.provideService(HostProcess.Environment, {
              [MTALK_OVERLAY_SUPERVISED_ENV]: "1",
              [MTALK_OVERLAY_SUPERVISOR_PID_ENV]: "not-a-pid",
              [MTALK_OVERLAY_TRIAL_DIR_ENV]: signalsDir,
              [MTALK_OVERLAY_TRIAL_ID_ENV]: "trial-ignored",
            }),
          );
          expect(unverifiedResult).toBeUndefined();
          expect(
            NodeFS.existsSync(overlayTrialSignalPath(signalsDir, "prepared", "trial-ignored")),
          ).toBe(false);
        } finally {
          clearTrialProcessEnv();
          NodeFS.rmSync(signalsDir, { recursive: true, force: true });
        }
      }),
  );
});
