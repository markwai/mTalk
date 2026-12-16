// oxlint-disable effecttsgo/node-builtin-import -- Test fixtures inspect real SQLite files, symlinks, and tarballs on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  computeShellBuildId,
  MTALK_OVERLAY_META_FILE,
  MTALK_OVERLAY_TRIAL_DIR_ENV,
  MTALK_OVERLAY_TRIAL_ID_ENV,
  MTALK_TRIAL_DB_FILES,
  overlayCurrentLinkPath,
  overlayRequestPath,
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
import { countActiveAgentTurnsFromFile } from "./activeWork.ts";
import {
  backupOverlayDatabasesOnce,
  discardOverlayDatabases,
  overlayDatabaseBackupBlocker,
  overlayDatabaseRestorePending,
  restoreOverlayDatabases,
} from "./DatabaseTrial.ts";
import { stageOverlayFromDirectory, stageOverlayFromTarball } from "./extract.ts";
import { wrapServiceLauncherClient } from "./OverlayTrialClient.ts";

function makeTempDir(prefix: string): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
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

describe("mTalk split-updater overlay core", () => {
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
    } finally {
      NodeFS.rmSync(baseDir, { recursive: true, force: true });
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
      // Previous hashed asset carried forward; unhashed file not copied.
      expect(
        NodeFS.existsSync(
          NodePath.join(next.generationDir, "client", "assets", "chunk-12345678.js"),
        ),
      ).toBe(true);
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
      appCode: { assetName: "mTalk-appcode-arm64.tar.gz", sha256: "a".repeat(64), sizeBytes: 100 },
      fullApp: { assetName: "mTalk-darwin-arm64.tar.gz", sha256: "b".repeat(64), sizeBytes: 200 },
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

  it("counts only executing agent runs and ignores waiting/completed runs", () => {
    const tmp = makeTempDir("mtalk-active-turns-");
    const dbPath = NodePath.join(tmp, "statev2.sqlite");
    try {
      const db = new NodeSqlite.DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE orchestration_v2_projection_runs (id TEXT PRIMARY KEY, status TEXT NOT NULL);
        INSERT INTO orchestration_v2_projection_runs VALUES
          ('r1', 'running'),
          ('r2', 'preparing'),
          ('r3', 'waiting'),
          ('r4', 'completed');
      `);
      db.close();
      expect(countActiveAgentTurnsFromFile(dbPath)).toBe(2);
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.live("OverlayTrialClient parks prepareTrial until Electron writes committed signal", () =>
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
            [MTALK_OVERLAY_TRIAL_DIR_ENV]: signalsDir,
            [MTALK_OVERLAY_TRIAL_ID_ENV]: trialId,
          }),
        );

        expect(result).toBeUndefined();
      } finally {
        NodeFS.rmSync(signalsDir, { recursive: true, force: true });
      }
    }),
  );
});
