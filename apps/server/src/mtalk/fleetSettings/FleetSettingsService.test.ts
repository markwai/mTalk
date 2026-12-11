// @effect-diagnostics-next-line nodeBuiltinImport:off -- Isolated temp dir for test state files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Temp file path construction in tests.
import * as NodePath from "node:path";

import { it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type FleetSettingEntry,
  type MtalkPublishedEnvironment,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { describe, expect } from "vite-plus/test";

import * as ServerSettingsModule from "../../serverSettings.ts";
import * as FleetProfileService from "../remote/FleetProfileService.ts";
import {
  parseFleetSettingsFileContent,
  serializeFleetSettingsDoc,
  type FleetSettingsFileRead,
  type FleetSettingsFileWriteResult,
} from "./fleetSettingsFile.ts";
import * as FleetSettingsService from "./FleetSettingsService.ts";

function makeTempStateFile(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-fleet-settings-test-"));
  return NodePath.join(dir, "mtalk-fleet-settings.json");
}

function makeMockProfile(input: {
  readonly envId?: string;
  readonly repoFullName?: string | null;
  readonly fleetConnected?: boolean;
  readonly removedFromFleet?: boolean;
  readonly peers?: ReadonlyArray<MtalkPublishedEnvironment>;
}) {
  const localEnvId = EnvironmentId.make(input.envId ?? "env-local");
  let state = {
    repoFullName: input.repoFullName ?? "markwai/mtalk-config",
    fleetConnected: input.fleetConnected ?? true,
    removedFromFleet: input.removedFromFleet ?? false,
    authGeneration: 1,
    peers: input.peers ?? [],
  };

  const service = FleetProfileService.FleetProfileService.of({
    usageHostState: Effect.die("unused"),
    usageHostChanges: Stream.empty,
    hubRoutingState: Effect.die("unused"),
    hubRoutingChanges: Stream.empty,
    saveHubRoutingPolicy: () => Effect.die("unused"),
    setUsageHost: () => Effect.die("unused"),
    setSearchHost: () => Effect.die("unused"),
    searchHostView: Effect.die("unused"),
    mintFeedCredential: () => Effect.die("unused"),
    status: () => Effect.die("unused"),
    startDeviceAuth: () => Effect.die("unused"),
    pollDeviceAuth: () => Effect.die("unused"),
    configure: () => Effect.die("unused"),
    syncNow: () => Effect.die("unused"),
    signOut: () => Effect.die("unused"),
    removeEnvironment: () => Effect.die("unused"),
    rejoinFleet: () => Effect.die("unused"),
    fleetChanges: Stream.empty,
    reportAutoLinkStatuses: () => Effect.void,
    mintRemotePairing: () => Effect.die("unused"),
    verifyOwnerToken: () => Effect.die("unused"),
    checkAuthFence: (fence) => Effect.succeed(fence.authGeneration === state.authGeneration),
    issueFeedToken: () => Effect.die("unused"),
    verifyFeedToken: () => Effect.succeed(false),
    getFleetSettingsContext: () =>
      Effect.succeed({
        localEnvironmentId: localEnvId,
        fleetConnected:
          state.fleetConnected && !state.removedFromFleet && state.repoFullName !== null,
        writable: state.fleetConnected && !state.removedFromFleet && state.repoFullName !== null,
        removedFromFleet: state.removedFromFleet,
        configRepo: state.repoFullName
          ? {
              owner: state.repoFullName.split("/")[0]!,
              repo: state.repoFullName.split("/")[1]!,
              fullName: state.repoFullName,
              htmlUrl: `https://github.com/${state.repoFullName}`,
              isPrivate: true,
            }
          : null,
        accessToken: state.fleetConnected ? "ghu_test_token" : null,
        fence: state.fleetConnected
          ? { ownerGithubId: 42, authGeneration: state.authGeneration }
          : null,
        environments: state.peers,
      }),
  });

  return {
    layer: Layer.succeed(FleetProfileService.FleetProfileService, service),
    update: (patch: Partial<typeof state>) => {
      state = { ...state, ...patch };
    },
  };
}

describe("fleetSettingsFile", () => {
  it("preserves unknown top-level namespaces (client, keybindings) and skips malformed server entries", () => {
    const raw = JSON.stringify({
      version: 1,
      server: {
        branchNamePrefix: { value: "mw", updatedAt: "2026-12-11T10:00:00.000Z", by: "env-a" },
        broken: { value: 123, updatedAt: "not-a-date", by: "env-a" },
        futureKey: { value: { nested: true }, updatedAt: "2026-12-11T10:00:00.000Z", by: "env-a" },
      },
      client: { theme: { value: "dark", updatedAt: "2026-12-11T10:00:00.000Z", by: "ios-1" } },
      keybindings: { custom: [] },
    });
    const parsed = parseFleetSettingsFileContent(raw);
    expect(parsed).not.toBeNull();
    expect(Object.keys(parsed!.server)).toEqual(["branchNamePrefix", "futureKey"]);
    expect(parsed!.extraTopLevel).toEqual({
      client: { theme: { value: "dark", updatedAt: "2026-12-11T10:00:00.000Z", by: "ios-1" } },
      keybindings: { custom: [] },
    });

    const roundTripped = JSON.parse(serializeFleetSettingsDoc(parsed!));
    expect(roundTripped.client).toEqual(parsed!.extraTopLevel.client);
    expect(roundTripped.keybindings).toEqual({ custom: [] });
    expect(roundTripped.server.futureKey.value).toEqual({ nested: true });
  });
});

describe("FleetSettingsService", () => {
  it.effect(
    "pushes local edits, pokes peers, enforces Local only overrides, and snaps back on reset",
    () =>
      Effect.gen(function* () {
        const stateFile = makeTempStateFile();
        let remoteServer: Record<string, FleetSettingEntry> = {
          branchNamePrefix: {
            value: "fleet",
            updatedAt: "2026-12-11T10:00:00.000Z",
            by: "env-other",
          },
        };
        let remoteSha = "sha-1";
        const pokedPeers: Array<{ envId: string; sha: string | null }> = [];
        const savedBatches: Array<Record<string, FleetSettingEntry>> = [];
        let pokeSignal = yield* Deferred.make<void>();

        const mockProfile = makeMockProfile({
          peers: [
            {
              version: 1,
              environmentId: EnvironmentId.make("env-peer"),
              label: "Mac Studio",
              platform: "darwin",
              endpoints: [{ kind: "cloudflare", url: "https://studio.example.com" }],
              updatedAt: "2026-12-11T10:00:00.000Z",
            },
          ],
        });

        yield* Effect.gen(function* () {
          const settings = yield* ServerSettingsModule.ServerSettingsService;
          const fleet = yield* FleetSettingsService.make({
            stateFilePath: stateFile,
            devServerBlockedOverride: false,
            skipStartupSync: true,
            flushDebounceMs: 50,
            readRawPersisted: () =>
              Effect.succeed({
                status: "ok",
                rawKeys: new Set(),
                settings: DEFAULT_SERVER_SETTINGS,
              }),
            readRemoteFile: async (): Promise<FleetSettingsFileRead> => ({
              exists: true,
              sha: remoteSha,
              doc: { version: 1, server: { ...remoteServer }, extraTopLevel: {} },
            }),
            saveRemoteFile: async (_repo, pending): Promise<FleetSettingsFileWriteResult> => {
              savedBatches.push({ ...pending });
              remoteServer = { ...remoteServer, ...pending };
              remoteSha = `sha-${savedBatches.length + 1}`;
              return {
                status: "saved",
                sha: remoteSha,
                doc: { version: 1, server: { ...remoteServer }, extraTopLevel: {} },
                written: true,
              };
            },
            pokePeer: ({ peer, sha }) =>
              Effect.gen(function* () {
                pokedPeers.push({ envId: peer.environmentId, sha });
                yield* Deferred.succeed(pokeSignal, undefined);
              }),
          });

          const afterJoin = yield* fleet.syncNow();
          expect(afterJoin.fleetConnected).toBe(true);
          expect((yield* settings.getSettings).branchNamePrefix).toBe("fleet");

          // Local edit on non-overridden key pushes to fleet & pokes peer
          yield* settings.updateSettings({ ghqCloneLayout: true });
          yield* Effect.yieldNow;
          yield* TestClock.adjust("100 millis");
          yield* Deferred.await(pokeSignal);
          expect(savedBatches.length).toBe(1);
          expect(savedBatches[0]?.ghqCloneLayout?.value).toBe(true);
          expect(pokedPeers).toEqual([{ envId: "env-peer", sha: "sha-2" }]);

          // Resetting back to default writes explicit default entry (not deletion)
          pokeSignal = yield* Deferred.make<void>();
          yield* settings.updateSettings({ ghqCloneLayout: false });
          yield* Effect.yieldNow;
          yield* TestClock.adjust("100 millis");
          yield* Deferred.await(pokeSignal);
          expect(savedBatches.length).toBe(2);
          expect(savedBatches[1]?.ghqCloneLayout?.value).toBe(false);

          // Mark branchNamePrefix as Local only override -> edits stay local, remote updates ignored
          const withOverride = yield* fleet.setOverride({
            entryKey: "branchNamePrefix",
            override: true,
          });
          expect(withOverride.overrideKeys).toContain("branchNamePrefix");

          yield* settings.updateSettings({ branchNamePrefix: "my-laptop-only" });
          yield* Effect.yieldNow;
          yield* TestClock.adjust("100 millis");
          expect(savedBatches.length).toBe(2);

          // Remote changes branchNamePrefix -> local override survives sync
          remoteServer.branchNamePrefix = {
            value: "fleet-v2",
            updatedAt: "2026-12-11T15:00:00.000Z",
            by: "env-other",
          };
          remoteSha = "sha-remote-2";
          yield* fleet.syncNow();
          expect((yield* settings.getSettings).branchNamePrefix).toBe("my-laptop-only");

          // Clearing override snaps immediately to fleet-v2
          const afterReset = yield* fleet.reset({ entryKey: "branchNamePrefix" });
          expect(afterReset.overrideKeys).not.toContain("branchNamePrefix");
          expect((yield* settings.getSettings).branchNamePrefix).toBe("fleet-v2");
        }).pipe(
          Effect.scoped,
          Effect.provide(Layer.merge(ServerSettingsModule.layerTest(), mockProfile.layer)),
        );
      }),
  );

  it.effect(
    "handles D3 join conflicts, destructive cleanup opt-in, corrupt settings pause, and dev isolation",
    () =>
      Effect.gen(function* () {
        const stateFile = makeTempStateFile();
        const remoteServer: Record<string, FleetSettingEntry> = {
          branchNamePrefix: { value: "fleet", updatedAt: "2026-12-11T10:00:00.000Z", by: "env-a" },
          cleanup: {
            value: {
              worktreeCleanup: { mode: "off" },
              storageCleanup: {
                ...DEFAULT_SERVER_SETTINGS.storageCleanup,
                worktreeOnMerge: true,
              },
            },
            updatedAt: "2026-12-11T10:00:00.000Z",
            by: "env-a",
          },
        };
        const mockProfile = makeMockProfile({});

        yield* Effect.gen(function* () {
          const settings = yield* ServerSettingsModule.ServerSettingsService;
          yield* settings.updateSettings({ branchNamePrefix: "custom-local" });

          let corrupt = true;
          const fleet = yield* FleetSettingsService.make({
            stateFilePath: stateFile,
            devServerBlockedOverride: false,
            skipStartupSync: true,
            flushDebounceMs: 50,
            readRawPersisted: () =>
              corrupt
                ? Effect.succeed({ status: "error" as const, reason: "Unexpected token" })
                : settings.getSettings.pipe(
                    Effect.map((s) => ({
                      status: "ok" as const,
                      rawKeys: new Set(["branchNamePrefix"]),
                      settings: s,
                    })),
                    Effect.orElseSucceed(() => ({
                      status: "error" as const,
                      reason: "settings error",
                    })),
                  ),
            readRemoteFile: async () => ({
              exists: true,
              sha: "sha-1",
              doc: { version: 1, server: { ...remoteServer }, extraTopLevel: {} },
            }),
            saveRemoteFile: async () => ({
              status: "saved",
              sha: "sha-1",
              doc: { version: 1, server: { ...remoteServer }, extraTopLevel: {} },
              written: false,
            }),
          });

          const paused = yield* fleet.syncNow();
          expect(paused.pausedReason).toContain("Unexpected token");

          corrupt = false;
          const joined = yield* fleet.syncNow();
          expect(joined.pausedReason).toBeNull();
          expect(joined.joinConflicts.map((c) => c.entryKey)).toEqual([
            "cleanup",
            "branchNamePrefix",
          ]);

          const resolved = yield* fleet.resolveJoin({
            choice: "use-fleet",
            includeDestructive: false,
          });
          expect(resolved.joinConflicts).toEqual([]);
          expect(resolved.overrideKeys).toContain("cleanup");
          expect((yield* settings.getSettings).branchNamePrefix).toBe("fleet");
          expect((yield* settings.getSettings).storageCleanup.worktreeOnMerge).toBe(false);

          let remoteReadCount = 0;
          const devFleet = yield* FleetSettingsService.make({
            stateFilePath: makeTempStateFile(),
            devServerBlockedOverride: true,
            readRemoteFile: async () => {
              remoteReadCount += 1;
              throw new Error("should not be called");
            },
          });
          const devSnap = yield* devFleet.syncNow();
          expect(devSnap.devServerBlocked).toBe(true);
          expect(remoteReadCount).toBe(0);
        }).pipe(
          Effect.scoped,
          Effect.provide(Layer.merge(ServerSettingsModule.layerTest(), mockProfile.layer)),
        );
      }),
  );

  it.effect(
    "handles peer pokes, repo switches without leaking old values, and sign-out/removal fencing",
    () =>
      Effect.gen(function* () {
        const stateFile = makeTempStateFile();
        let remoteReads = 0;
        let remoteSha = "sha-initial";
        let remoteServer: Record<string, FleetSettingEntry> = {
          branchNamePrefix: {
            value: "repo-a",
            updatedAt: "2026-12-11T10:00:00.000Z",
            by: "env-a",
          },
        };
        const savedRepos: string[] = [];
        let pokeReadDone = yield* Deferred.make<void>();
        let signalOnRead = false;

        const mockProfile = makeMockProfile({ repoFullName: "markwai/repo-a" });

        yield* Effect.gen(function* () {
          const settings = yield* ServerSettingsModule.ServerSettingsService;
          const fleet = yield* FleetSettingsService.make({
            stateFilePath: stateFile,
            devServerBlockedOverride: false,
            skipStartupSync: true,
            flushDebounceMs: 500,
            readRawPersisted: () =>
              Effect.succeed({
                status: "ok",
                rawKeys: new Set(),
                settings: DEFAULT_SERVER_SETTINGS,
              }),
            readRemoteFile: async (): Promise<FleetSettingsFileRead> => {
              remoteReads += 1;
              if (signalOnRead) {
                Deferred.doneUnsafe(pokeReadDone, Exit.void);
              }
              return {
                exists: true,
                sha: remoteSha,
                doc: { version: 1, server: { ...remoteServer }, extraTopLevel: {} },
              };
            },
            saveRemoteFile: async (repo, pending): Promise<FleetSettingsFileWriteResult> => {
              savedRepos.push(`${repo.owner}/${repo.repo}`);
              remoteServer = { ...remoteServer, ...pending };
              remoteSha = `sha-saved-${savedRepos.length}`;
              return {
                status: "saved",
                sha: remoteSha,
                doc: { version: 1, server: { ...remoteServer }, extraTopLevel: {} },
                written: true,
              };
            },
          });

          yield* fleet.syncNow();
          expect((yield* settings.getSettings).branchNamePrefix).toBe("repo-a");
          const readsAfterJoin = remoteReads;

          // Matching sha poke is a no-op
          yield* fleet.handlePoke({ sha: remoteSha });
          yield* Effect.yieldNow;
          expect(remoteReads).toBe(readsAfterJoin);

          // New sha poke triggers pull immediately
          pokeReadDone = yield* Deferred.make<void>();
          signalOnRead = true;
          remoteServer = {
            branchNamePrefix: {
              value: "repo-a-v2",
              updatedAt: "2026-12-11T11:00:00.000Z",
              by: "env-b",
            },
          };
          remoteSha = "sha-poked-2";
          yield* fleet.handlePoke({ sha: remoteSha });
          yield* Deferred.await(pokeReadDone);
          signalOnRead = false;
          // Wait for the sync semaphore so the poke's apply completes cleanly.
          yield* fleet.syncNow();
          expect(remoteReads).toBeGreaterThan(readsAfterJoin);
          expect((yield* settings.getSettings).branchNamePrefix).toBe("repo-a-v2");

          // Queue a local edit, then switch repos before debounce fires -> old pending write dropped
          yield* settings.updateSettings({ ghqCloneLayout: true });
          yield* Effect.yieldNow;
          mockProfile.update({ repoFullName: "markwai/repo-b", authGeneration: 2 });
          remoteServer = {};
          remoteSha = "sha-repo-b";
          const switched = yield* fleet.syncNow();
          expect(switched.configRepoFullName).toBe("markwai/repo-b");
          expect(switched.pendingPushCount).toBe(0);
          expect(savedRepos).toEqual([]);

          // Removal from fleet pauses sync and keeps local settings intact
          mockProfile.update({ removedFromFleet: true });
          const removed = yield* fleet.syncNow();
          expect(removed.fleetConnected).toBe(false);
          expect(removed.pausedReason).toContain("removed from the fleet");
          expect((yield* settings.getSettings).branchNamePrefix).toBe("repo-a-v2");
        }).pipe(
          Effect.scoped,
          Effect.provide(Layer.merge(ServerSettingsModule.layerTest(), mockProfile.layer)),
        );
      }),
  );
});
