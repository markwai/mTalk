// oxlint-disable-next-line effecttsgo/node-builtin-import -- Isolated temp dir for test state files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Temp file path construction in tests.
import * as NodePath from "node:path";

import { it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MTALK_FLEET_SETTINGS_POKE_ROUTE,
  ProviderDriverKind,
  ProviderInstanceId,
  type FleetSettingEntry,
  type MtalkPublishedEnvironment,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { describe, expect } from "vite-plus/test";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ServerConfig from "../../config.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerSettingsModule from "../../serverSettings.ts";
import * as FleetFeedHttp from "../fleet/FleetFeedHttp.ts";
import * as FleetService from "../fleet/FleetService.ts";
import * as FleetProfileService from "../remote/FleetProfileService.ts";
import {
  parseFleetSettingsFileContent,
  saveFleetSettingsFile,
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
  let state: {
    repoFullName: string | null;
    fleetConnected: boolean;
    removedFromFleet: boolean;
    authGeneration: number;
    peers: ReadonlyArray<MtalkPublishedEnvironment>;
  } = {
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
    codexAccounts: () => Effect.die("unused"),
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

  it("retries 409/422 conflicts without re-stamping, detects seed races, and aborts on fence failure", async () => {
    const repo = { accessToken: "tok", owner: "markwai", repo: "mtalk-config" };
    let remoteBody: { content: string; sha: string } | null = {
      sha: "sha-1",
      content: JSON.stringify({
        version: 1,
        server: {
          branchNamePrefix: {
            value: "initial",
            updatedAt: "2026-12-11T10:00:00.000Z",
            by: "env-a",
          },
        },
        client: { theme: "dark" },
      }),
    };
    let putCalls = 0;
    const pendingTimestamp = "2026-12-11T10:05:00.000Z";
    const fetchStub = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET") {
        if (!remoteBody) return new Response("Not Found", { status: 404 });
        return Response.json({
          type: "file",
          sha: remoteBody.sha,
          content: Buffer.from(remoteBody.content, "utf8").toString("base64"),
          encoding: "base64",
        });
      }
      putCalls += 1;
      if (putCalls === 1) {
        // Concurrent Mac updated another key before our PUT landed.
        remoteBody = {
          sha: "sha-2",
          content: JSON.stringify({
            version: 1,
            server: {
              branchNamePrefix: {
                value: "concurrent-peer",
                updatedAt: "2026-12-11T10:02:00.000Z",
                by: "env-b",
              },
            },
            client: { theme: "dark" },
          }),
        };
        return new Response("Conflict", { status: 409 });
      }
      const parsed = JSON.parse(String(init?.body)) as { content: string };
      remoteBody = {
        sha: "sha-3",
        content: Buffer.from(parsed.content, "base64").toString("utf8"),
      };
      return Response.json({ content: { sha: "sha-3" } });
    }) as typeof fetch;

    const result = await saveFleetSettingsFile(
      repo,
      {
        ghqCloneLayout: {
          value: true,
          updatedAt: pendingTimestamp,
          by: "env-local",
        },
      },
      undefined,
      fetchStub,
    );
    expect(result.status).toBe("saved");
    expect(putCalls).toBe(2);
    if (result.status === "saved") {
      expect(result.sha).toBe("sha-3");
      expect(result.doc.server.branchNamePrefix?.value).toBe("concurrent-peer");
      expect(result.doc.server.ghqCloneLayout?.updatedAt).toBe(pendingTimestamp);
      expect(result.doc.extraTopLevel).toEqual({ client: { theme: "dark" } });
    }

    // seedOnlyIfMissing detects an existing remote file instead of overwriting it.
    const raced = await saveFleetSettingsFile(
      repo,
      { ghqCloneLayout: { value: false, updatedAt: pendingTimestamp, by: "env-local" } },
      { seedOnlyIfMissing: true },
      fetchStub,
    );
    expect(raced.status).toBe("raced-with-existing");

    // beforeWrite fence returning false aborts before sending PUT.
    const putsBeforeFence = putCalls;
    const fenced = await saveFleetSettingsFile(
      repo,
      {
        ghqCloneLayout: {
          value: false,
          updatedAt: "2026-12-11T10:09:00.000Z",
          by: "env-local",
        },
      },
      { beforeWrite: async () => false },
      fetchStub,
    );
    expect(fenced.status).toBe("aborted-fence");
    expect(putCalls).toBe(putsBeforeFence);

    // filterPendingBeforeWrite returning null aborts before PUT.
    const filterNull = await saveFleetSettingsFile(
      repo,
      { ghqCloneLayout: { value: false, updatedAt: "2026-12-11T10:10:00.000Z", by: "env-local" } },
      { filterPendingBeforeWrite: async () => null },
      fetchStub,
    );
    expect(filterNull.status).toBe("aborted-fence");
    expect(putCalls).toBe(putsBeforeFence);

    // filterPendingBeforeWrite returning {} skips PUT even when remote file does not yet exist.
    remoteBody = null;
    const filterEmpty = await saveFleetSettingsFile(
      repo,
      { ghqCloneLayout: { value: true, updatedAt: "2026-12-11T10:11:00.000Z", by: "env-local" } },
      { seedOnlyIfMissing: true, filterPendingBeforeWrite: async () => ({}) },
      fetchStub,
    );
    expect(filterEmpty.status).toBe("saved");
    if (filterEmpty.status === "saved") {
      expect(filterEmpty.written).toBe(false);
    }
    expect(putCalls).toBe(putsBeforeFence);

    // filterPendingBeforeWrite re-runs on 409 retry and drops entries canceled mid-retry.
    let retryFilterCalls = 0;
    let retryPutCalls = 0;
    const retryFetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET") {
        return Response.json({
          type: "file",
          sha: `sha-r-${retryPutCalls}`,
          content: Buffer.from(JSON.stringify({ version: 1, server: {} }), "utf8").toString(
            "base64",
          ),
          encoding: "base64",
        });
      }
      retryPutCalls += 1;
      if (retryPutCalls === 1) return new Response("Conflict", { status: 409 });
      return Response.json({ content: { sha: "sha-r-final" } });
    }) as typeof fetch;

    const retryResult = await saveFleetSettingsFile(
      repo,
      {
        branchNamePrefix: {
          value: "canceled",
          updatedAt: "2026-12-11T10:12:00.000Z",
          by: "env-local",
        },
        ghqCloneLayout: {
          value: true,
          updatedAt: "2026-12-11T10:12:01.000Z",
          by: "env-local",
        },
      },
      {
        filterPendingBeforeWrite: async (entries) => {
          retryFilterCalls += 1;
          if (retryFilterCalls === 1) return entries;
          const { branchNamePrefix: _canceled, ...rest } = entries;
          return rest;
        },
      },
      retryFetch,
    );
    expect(retryFilterCalls).toBe(2);
    expect(retryPutCalls).toBe(2);
    expect(retryResult.status).toBe("saved");
    if (retryResult.status === "saved") {
      expect(retryResult.doc.server.branchNamePrefix).toBeUndefined();
      expect(retryResult.doc.server.ghqCloneLayout?.value).toBe(true);
    }
  });
});

describe("FleetSettingsService", () => {
  it.effect("does not seed a legacy thread-groups opt-out into a new fleet", () =>
    Effect.gen(function* () {
      const stateFile = makeTempStateFile();
      const settingsDir = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "mtalk-legacy-settings-"),
      );
      let seeded: Readonly<Record<string, FleetSettingEntry>> | undefined;
      const mockProfile = makeMockProfile({});

      yield* Effect.gen(function* () {
        const { settingsPath } = yield* ServerConfig.ServerConfig;
        NodeFS.mkdirSync(NodePath.dirname(settingsPath), { recursive: true });
        NodeFS.writeFileSync(settingsPath, JSON.stringify({ threadGroupsEnabled: false }), "utf8");
        const fleet = yield* FleetSettingsService.make({
          stateFilePath: stateFile,
          devServerBlockedOverride: false,
          skipStartupSync: true,
          readRemoteFile: async () => ({
            exists: false,
            sha: null,
            doc: { version: 1, server: {}, extraTopLevel: {} },
          }),
          saveRemoteFile: async (_repo, pending) => {
            seeded = pending;
            return {
              status: "saved" as const,
              sha: "sha-seeded",
              doc: { version: 1, server: pending, extraTopLevel: {} },
              written: true,
            };
          },
        });

        yield* fleet.syncNow();
        expect(seeded?.threadGroupsEnabled).toBeUndefined();
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            ServerSettingsModule.layerTest(),
            ServerConfig.layerTest(settingsDir, settingsDir),
            mockProfile.layer,
          ).pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      );
    }),
  );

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

  it.effect(
    "protects intervening local edits during a pull, aborts on fence failure, and skips provider-mutation fallbacks",
    () =>
      Effect.gen(function* () {
        const stateFile = makeTempStateFile();
        const pullBlocked = Promise.withResolvers<void>();
        const pullStarted = yield* Deferred.make<void>();
        let blockNextRead = false;
        let bumpGenBeforeWrite = false;
        let remoteServer: Record<string, FleetSettingEntry> = {
          branchNamePrefix: {
            value: "fleet-initial",
            updatedAt: "2026-12-11T10:00:00.000Z",
            by: "env-other",
          },
        };
        let remoteSha = "sha-1";
        const savedBatches: Array<Record<string, FleetSettingEntry>> = [];
        const mockProfile = makeMockProfile({});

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
            readRemoteFile: async (): Promise<FleetSettingsFileRead> => {
              if (blockNextRead) {
                Deferred.doneUnsafe(pullStarted, Exit.void);
                await pullBlocked.promise;
              }
              return {
                exists: true,
                sha: remoteSha,
                doc: { version: 1, server: { ...remoteServer }, extraTopLevel: {} },
              };
            },
            saveRemoteFile: async (_repo, pending, opts): Promise<FleetSettingsFileWriteResult> => {
              if (bumpGenBeforeWrite) {
                bumpGenBeforeWrite = false;
                mockProfile.update({ authGeneration: 99 });
              }
              if (opts?.beforeWrite && !(await opts.beforeWrite())) {
                return { status: "aborted-fence" };
              }
              const effectivePending = opts?.filterPendingBeforeWrite
                ? await opts.filterPendingBeforeWrite(pending)
                : pending;
              if (effectivePending === null) {
                return { status: "aborted-fence" };
              }
              if (Object.keys(effectivePending).length === 0) {
                return {
                  status: "saved",
                  sha: remoteSha,
                  doc: { version: 1, server: { ...remoteServer }, extraTopLevel: {} },
                  written: false,
                };
              }
              savedBatches.push({ ...effectivePending });
              remoteServer = { ...remoteServer, ...effectivePending };
              remoteSha = `sha-saved-${savedBatches.length}`;
              return {
                status: "saved",
                sha: remoteSha,
                doc: { version: 1, server: { ...remoteServer }, extraTopLevel: {} },
                written: true,
              };
            },
          });

          yield* fleet.syncNow();
          expect((yield* settings.getSettings).branchNamePrefix).toBe("fleet-initial");

          // Start a pull that returns an older/different fleet value while user edits locally.
          blockNextRead = true;
          remoteServer = {
            branchNamePrefix: {
              value: "fleet-stale-remote",
              updatedAt: "2026-12-11T10:30:00.000Z",
              by: "env-other",
            },
          };
          remoteSha = "sha-2";
          const pullFiber = yield* Effect.forkScoped(fleet.syncNow());
          yield* Deferred.await(pullStarted);

          // User edits branchNamePrefix while the pull is in flight.
          yield* settings.updateSettings({ branchNamePrefix: "user-edit-during-pull" });
          yield* Effect.yieldNow;
          pullBlocked.resolve();
          yield* Fiber.join(pullFiber);
          blockNextRead = false;

          // Local edit must NOT be clobbered by the stale pull!
          expect((yield* settings.getSettings).branchNamePrefix).toBe("user-edit-during-pull");
          yield* TestClock.adjust("100 millis");
          yield* fleet.syncNow();
          expect((yield* settings.getSettings).branchNamePrefix).toBe("user-edit-during-pull");

          // Auth fence failure during flush must abort BEFORE applying remote entries locally.
          remoteServer = {
            branchNamePrefix: {
              value: "applied-after-signout",
              updatedAt: "2026-12-11T12:00:00.000Z",
              by: "env-other",
            },
          };
          remoteSha = "sha-3";
          yield* settings.updateSettings({ ghqCloneLayout: true });
          yield* Effect.yieldNow;
          const savesBefore = savedBatches.length;
          bumpGenBeforeWrite = true;
          yield* fleet.syncNow();
          expect(savedBatches.length).toBe(savesBefore);
          expect((yield* settings.getSettings).branchNamePrefix).toBe("user-edit-during-pull");

          // Provider-mutation fallback (disabling a local provider) updates locally without pushing F* selection to fleet.
          yield* fleet.syncNow();
          const savesBeforeProvider = savedBatches.length;
          const codexId = ProviderInstanceId.make("codex");
          yield* settings.updateProviderInstance(
            {
              operation: "upsert",
              instanceId: codexId,
              instance: {
                driver: ProviderDriverKind.make("codex"),
                displayName: "Codex",
                enabled: false,
                config: {},
              },
            },
            {
              textGenerationModelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: "claude-haiku-5-5",
              },
            },
          );
          yield* Effect.yieldNow;
          yield* TestClock.adjust("100 millis");
          expect((yield* settings.getSettings).textGenerationModelSelection).toEqual({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-haiku-5-5",
          });
          expect(savedBatches.length).toBe(savesBeforeProvider);

          // Plain updateSettings for the same F* selection DOES push to fleet (proving guard is non-vacuous).
          yield* settings.updateSettings({
            textGenerationModelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-sonnet-5-5",
            },
          });
          yield* Effect.yieldNow;
          yield* TestClock.adjust("100 millis");
          yield* fleet.syncNow();
          expect(savedBatches.length).toBe(savesBeforeProvider + 1);
          expect(savedBatches.at(-1)?.textGenerationModelSelection?.value).toEqual({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-sonnet-5-5",
          });

          // Atomic per-key revision guard rejects raced fleet keys while unrelated local edits still let fleet keys apply.
          const revsBeforeLocal = yield* settings.getLocalKeyRevisions!;
          yield* settings.updateSettings({
            branchNamePrefix: "committed-before-fleet-apply",
            keepAwakeWhileAgentsWork: true,
          });
          yield* settings.updateSettingsFromFleet!(
            { branchNamePrefix: "stale-remote-value", defaultAutoPull: false },
            { expectedKeyRevisions: revsBeforeLocal },
          );
          const afterFencedApply = yield* settings.getSettings;
          expect(afterFencedApply.branchNamePrefix).toBe("committed-before-fleet-apply");
          expect(afterFencedApply.defaultAutoPull).toBe(false);
        }).pipe(
          Effect.scoped,
          Effect.provide(Layer.merge(ServerSettingsModule.layerTest(), mockProfile.layer)),
        );
      }),
  );

  it.effect(
    "prevents repo-switch re-seeding with real rawKeys, guards steady-state destructive cleanup, and keeps bulk reset safe",
    () =>
      Effect.gen(function* () {
        const stateFile = makeTempStateFile();
        let remoteExists = true;
        let remoteSha: string | null = "sha-a-1";
        let remoteServer: Record<string, FleetSettingEntry> = {
          branchNamePrefix: {
            value: "from-repo-a",
            updatedAt: "2026-12-11T10:00:00.000Z",
            by: "env-other",
          },
        };
        const savedEntries: Array<{ repo: string; pending: Record<string, FleetSettingEntry> }> =
          [];
        const mockProfile = makeMockProfile({ repoFullName: "markwai/repo-a" });

        yield* Effect.gen(function* () {
          const settings = yield* ServerSettingsModule.ServerSettingsService;
          const fleet = yield* FleetSettingsService.make({
            stateFilePath: stateFile,
            devServerBlockedOverride: false,
            skipStartupSync: true,
            flushDebounceMs: 50,
            // Simulate REAL settings.json where materialized fleet keys appear in rawKeys!
            readRawPersisted: () =>
              settings.getSettings.pipe(
                Effect.map((s) => {
                  const rawKeys = new Set<string>();
                  if (s.branchNamePrefix !== DEFAULT_SERVER_SETTINGS.branchNamePrefix) {
                    rawKeys.add("branchNamePrefix");
                  }
                  if (s.ghqCloneLayout !== DEFAULT_SERVER_SETTINGS.ghqCloneLayout) {
                    rawKeys.add("ghqCloneLayout");
                  }
                  return { status: "ok" as const, rawKeys, settings: s };
                }),
                Effect.orElseSucceed(() => ({ status: "error" as const, reason: "read error" })),
              ),
            readRemoteFile: async (): Promise<FleetSettingsFileRead> => ({
              exists: remoteExists,
              sha: remoteSha,
              doc: { version: 1, server: { ...remoteServer }, extraTopLevel: {} },
            }),
            saveRemoteFile: async (repo, pending): Promise<FleetSettingsFileWriteResult> => {
              savedEntries.push({ repo: `${repo.owner}/${repo.repo}`, pending: { ...pending } });
              remoteExists = true;
              remoteServer = { ...remoteServer, ...pending };
              remoteSha = `sha-saved-${savedEntries.length}`;
              return {
                status: "saved",
                sha: remoteSha,
                doc: { version: 1, server: { ...remoteServer }, extraTopLevel: {} },
                written: true,
              };
            },
          });

          // Join Repo A -> adopts "from-repo-a" (which now appears in rawKeys on disk).
          yield* fleet.syncNow();
          expect((yield* settings.getSettings).branchNamePrefix).toBe("from-repo-a");

          // Switch to empty Repo B -> must NOT re-seed Repo A's materialized "from-repo-a"!
          mockProfile.update({ repoFullName: "markwai/repo-b", authGeneration: 2 });
          remoteExists = false;
          remoteSha = null;
          remoteServer = {};
          const emptyJoin = yield* fleet.syncNow();
          expect(emptyJoin.configRepoFullName).toBe("markwai/repo-b");
          expect(savedEntries).toEqual([]);

          // Later, another Mac publishes destructive cleanup rules to Repo B -> must NOT silently auto-adopt!
          remoteExists = true;
          remoteSha = "sha-b-cleanup";
          remoteServer = {
            cleanup: {
              value: {
                worktreeCleanup: { mode: "off" },
                storageCleanup: {
                  ...DEFAULT_SERVER_SETTINGS.storageCleanup,
                  worktreeOnMerge: true,
                },
              },
              updatedAt: "2026-12-11T11:00:00.000Z",
              by: "env-other",
            },
          };
          const afterCleanupRemote = yield* fleet.syncNow();
          expect(afterCleanupRemote.joinConflicts.map((c) => c.entryKey)).toEqual(["cleanup"]);
          expect((yield* settings.getSettings).storageCleanup.worktreeOnMerge).toBe(false);

          // Resolve join keeping cleanup local -> creates a cleanup override.
          const resolved = yield* fleet.resolveJoin({
            choice: "use-fleet",
            includeDestructive: false,
          });
          expect(resolved.overrideKeys).toContain("cleanup");

          // Bulk reset({}) must preserve destructive cleanup override unless includeDestructive: true!
          yield* fleet.setOverride({ entryKey: "ghqCloneLayout", override: true });
          yield* settings.updateSettings({ ghqCloneLayout: true });
          const afterBulkReset = yield* fleet.reset({});
          expect(afterBulkReset.overrideKeys).toContain("cleanup");
          expect(afterBulkReset.overrideKeys).not.toContain("ghqCloneLayout");
          // Absent from remote -> clearing ghqCloneLayout override falls back to built-in default (false).
          expect((yield* settings.getSettings).ghqCloneLayout).toBe(false);
          expect((yield* settings.getSettings).storageCleanup.worktreeOnMerge).toBe(false);

          // Explicit includeDestructive: true clears cleanup override and applies fleet cleanup.
          const afterDestructiveReset = yield* fleet.reset({ includeDestructive: true });
          expect(afterDestructiveReset.overrideKeys).not.toContain("cleanup");
          expect((yield* settings.getSettings).storageCleanup.worktreeOnMerge).toBe(true);

          // Signing out after accepting destructive cleanup must reset consent for the next fleet.
          yield* settings.updateSettings({
            storageCleanup: DEFAULT_SERVER_SETTINGS.storageCleanup,
          });
          yield* Effect.yieldNow;
          mockProfile.update({ fleetConnected: false, repoFullName: null, authGeneration: 3 });
          yield* fleet.syncNow();

          // Join empty Repo C, then Repo C publishes destructive cleanup -> must prompt via joinConflicts.
          mockProfile.update({
            fleetConnected: true,
            repoFullName: "markwai/repo-c",
            authGeneration: 4,
          });
          remoteExists = false;
          remoteSha = null;
          remoteServer = {};
          yield* fleet.syncNow();

          remoteExists = true;
          remoteSha = "sha-c-cleanup";
          remoteServer = {
            cleanup: {
              value: {
                worktreeCleanup: { mode: "off" },
                storageCleanup: {
                  ...DEFAULT_SERVER_SETTINGS.storageCleanup,
                  worktreeOnMerge: true,
                },
              },
              updatedAt: "2026-12-11T14:00:00.000Z",
              by: "env-other",
            },
          };
          const afterRepoCCleanup = yield* fleet.syncNow();
          expect(afterRepoCCleanup.joinConflicts.map((c) => c.entryKey)).toEqual(["cleanup"]);
          expect((yield* settings.getSettings).storageCleanup.worktreeOnMerge).toBe(false);
        }).pipe(
          Effect.scoped,
          Effect.provide(Layer.merge(ServerSettingsModule.layerTest(), mockProfile.layer)),
        );
      }),
  );

  it.effect(
    "preserves local edits while paused, cancels active push on Local only override, and drains back-to-back pokes",
    () =>
      Effect.gen(function* () {
        const stateFile = makeTempStateFile();
        let corrupt = false;
        let remoteSha = "sha-1";
        let remoteServer: Record<string, FleetSettingEntry> = {
          branchNamePrefix: {
            value: "fleet-v1",
            updatedAt: "2026-12-11T10:00:00.000Z",
            by: "env-other",
          },
        };
        const savedBatches: Array<Record<string, FleetSettingEntry>> = [];
        let blockSave = false;
        const saveBlocked = Promise.withResolvers<void>();
        const saveStarted = yield* Deferred.make<void>();
        let blockPokeRead = false;
        const pokeReadBlocked = Promise.withResolvers<void>();
        const pokeReadStarted = yield* Deferred.make<void>();
        const secondPokeDone = yield* Deferred.make<void>();
        let remoteReadCount = 0;

        const mockProfile = makeMockProfile({});

        yield* Effect.gen(function* () {
          const settings = yield* ServerSettingsModule.ServerSettingsService;
          const fleet = yield* FleetSettingsService.make({
            stateFilePath: stateFile,
            devServerBlockedOverride: false,
            skipStartupSync: true,
            flushDebounceMs: 50,
            readRawPersisted: () =>
              corrupt
                ? Effect.succeed({ status: "error" as const, reason: "corrupt json" })
                : settings.getSettings.pipe(
                    Effect.map((s) => ({
                      status: "ok" as const,
                      rawKeys: new Set<string>(),
                      settings: s,
                    })),
                    Effect.orElseSucceed(() => ({
                      status: "error" as const,
                      reason: "read error",
                    })),
                  ),
            readRemoteFile: async (): Promise<FleetSettingsFileRead> => {
              remoteReadCount += 1;
              if (blockPokeRead) {
                blockPokeRead = false;
                Deferred.doneUnsafe(pokeReadStarted, Exit.void);
                await pokeReadBlocked.promise;
                return {
                  exists: true,
                  sha: "sha-poke-2",
                  doc: {
                    version: 1,
                    server: {
                      branchNamePrefix: {
                        value: "poke-rev-2",
                        updatedAt: "2026-12-11T11:00:00.000Z",
                        by: "env-other",
                      },
                    },
                    extraTopLevel: {},
                  },
                };
              }
              if (remoteSha === "sha-poke-3") {
                Deferred.doneUnsafe(secondPokeDone, Exit.void);
              }
              return {
                exists: true,
                sha: remoteSha,
                doc: { version: 1, server: { ...remoteServer }, extraTopLevel: {} },
              };
            },
            saveRemoteFile: async (_repo, pending, opts): Promise<FleetSettingsFileWriteResult> => {
              if (blockSave) {
                blockSave = false;
                Deferred.doneUnsafe(saveStarted, Exit.void);
                await saveBlocked.promise;
              }
              if (opts?.beforeWrite && !(await opts.beforeWrite())) {
                return { status: "aborted-fence" };
              }
              const effectivePending = opts?.filterPendingBeforeWrite
                ? await opts.filterPendingBeforeWrite(pending)
                : pending;
              if (effectivePending === null) return { status: "aborted-fence" };
              if (Object.keys(effectivePending).length === 0) {
                return {
                  status: "saved",
                  sha: remoteSha,
                  doc: { version: 1, server: { ...remoteServer }, extraTopLevel: {} },
                  written: false,
                };
              }
              savedBatches.push({ ...effectivePending });
              remoteServer = { ...remoteServer, ...effectivePending };
              remoteSha = `sha-saved-${savedBatches.length}`;
              return {
                status: "saved",
                sha: remoteSha,
                doc: { version: 1, server: { ...remoteServer }, extraTopLevel: {} },
                written: true,
              };
            },
          });

          yield* fleet.syncNow();
          expect((yield* settings.getSettings).branchNamePrefix).toBe("fleet-v1");

          // 1) Pause sync -> edit locally -> unpause -> edit MUST be preserved & pushed (not reverted).
          corrupt = true;
          const pausedSnap = yield* fleet.syncNow();
          expect(pausedSnap.pausedReason).toContain("corrupt json");
          yield* settings.updateSettings({ branchNamePrefix: "edited-while-paused" });
          yield* Effect.yieldNow;
          corrupt = false;
          yield* fleet.syncNow();
          expect((yield* settings.getSettings).branchNamePrefix).toBe("edited-while-paused");
          expect(remoteServer.branchNamePrefix?.value).toBe("edited-while-paused");

          // 2) Enabling Local only while a push is in flight cancels the PUT for that entry.
          const savesBeforeOverride = savedBatches.length;
          blockSave = true;
          yield* settings.updateSettings({ ghqCloneLayout: true });
          yield* Effect.yieldNow;
          const flushFiber = yield* Effect.forkScoped(fleet.syncNow());
          yield* Deferred.await(saveStarted);
          yield* fleet.setOverride({ entryKey: "ghqCloneLayout", override: true });
          saveBlocked.resolve();
          yield* Fiber.join(flushFiber);
          expect(savedBatches.length).toBe(savesBeforeOverride);
          expect(remoteServer.ghqCloneLayout).toBeUndefined();

          // 3) Back-to-back pokes arriving during an in-flight pull drain the newer sha immediately.
          const readsBeforePokes = remoteReadCount;
          blockPokeRead = true;
          remoteSha = "sha-poke-2";
          yield* fleet.handlePoke({ sha: "sha-poke-2" });
          yield* Deferred.await(pokeReadStarted);

          // Revision 3 arrives while revision 2's pull is still blocked!
          remoteSha = "sha-poke-3";
          remoteServer = {
            branchNamePrefix: {
              value: "poke-rev-3",
              updatedAt: "2026-12-11T12:00:00.000Z",
              by: "env-other",
            },
          };
          yield* fleet.handlePoke({ sha: "sha-poke-3" });
          pokeReadBlocked.resolve();
          yield* Deferred.await(secondPokeDone);
          yield* fleet.syncNow();
          expect(remoteReadCount).toBeGreaterThanOrEqual(readsBeforePokes + 2);
          expect((yield* settings.getSettings).branchNamePrefix).toBe("poke-rev-3");
        }).pipe(
          Effect.scoped,
          Effect.provide(Layer.merge(ServerSettingsModule.layerTest(), mockProfile.layer)),
        );
      }),
  );

  it.effect(
    "cancels initial seed upload through the real saveFleetSettingsFile when Local only is enabled mid-seed",
    () =>
      Effect.gen(function* () {
        const stateFile = makeTempStateFile();
        const seedGetStarted = yield* Deferred.make<void>();
        const releaseSeedGet = Promise.withResolvers<void>();
        let putCount = 0;

        const seedFetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "GET") {
            Deferred.doneUnsafe(seedGetStarted, Exit.void);
            await releaseSeedGet.promise;
            return new Response("Not Found", { status: 404 });
          }
          putCount += 1;
          return Response.json({ content: { sha: "sha-should-not-happen" } });
        }) as typeof fetch;

        const mockProfile = makeMockProfile({ repoFullName: "markwai/empty-repo" });

        yield* Effect.gen(function* () {
          const settings = yield* ServerSettingsModule.ServerSettingsService;
          const fleet = yield* FleetSettingsService.make({
            stateFilePath: stateFile,
            devServerBlockedOverride: false,
            skipStartupSync: true,
            flushDebounceMs: 60_000,
            readRawPersisted: () =>
              settings.getSettings.pipe(
                Effect.map((s) => ({
                  status: "ok" as const,
                  rawKeys: new Set(["branchNamePrefix"]),
                  settings: s,
                })),
                Effect.orElseSucceed(() => ({ status: "error" as const, reason: "read error" })),
              ),
            readRemoteFile: async () => ({
              exists: false,
              sha: null,
              doc: { version: 1, server: {}, extraTopLevel: {} },
            }),
            saveRemoteFile: (repo, pending, opts) =>
              saveFleetSettingsFile(repo, pending, opts, seedFetch),
          });

          // Queue branchNamePrefix into pendingWrites BEFORE starting the blocked join.
          yield* settings.updateSettings({ branchNamePrefix: "local-only-prefix" });
          yield* Effect.yieldNow;
          expect((yield* fleet.getSnapshot()).pendingPushCount).toBe(1);

          const joinFiber = yield* Effect.forkScoped(fleet.syncNow());
          yield* Deferred.await(seedGetStarted);
          yield* fleet.setOverride({ entryKey: "branchNamePrefix", override: true });
          releaseSeedGet.resolve();
          const snap = yield* Fiber.join(joinFiber);

          expect(snap.overrideKeys).toContain("branchNamePrefix");
          expect(snap.pendingPushCount).toBe(0);
          expect(putCount).toBe(0);
        }).pipe(
          Effect.scoped,
          Effect.provide(Layer.merge(ServerSettingsModule.layerTest(), mockProfile.layer)),
        );
      }),
  );

  it.effect(
    "readRawPersistedSettings excludes managed policy overlays and flags corrupt JSON",
    () =>
      Effect.gen(function* () {
        const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-raw-settings-test-"));

        const managedPolicy = {
          organization: "Acme",
          sourcePath: "/etc/t3/managed.json",
          defaults: { ghqCloneLayout: true },
          locked: { defaultAutoPull: false },
          lockedSettings: ["defaultAutoPull"],
        } as const;

        yield* Effect.gen(function* () {
          const { settingsPath } = yield* ServerConfig.ServerConfig;
          NodeFS.mkdirSync(NodePath.dirname(settingsPath), { recursive: true });
          NodeFS.writeFileSync(settingsPath, JSON.stringify({ branchNamePrefix: "mw" }), "utf8");

          const raw = yield* ServerSettingsModule.readRawPersistedSettings;
          expect(raw.status).toBe("ok");
          if (raw.status === "ok") {
            expect(raw.rawKeys.has("branchNamePrefix")).toBe(true);
            expect(raw.rawKeys.has("ghqCloneLayout")).toBe(false);
            expect(raw.rawKeys.has("defaultAutoPull")).toBe(false);
            expect(raw.settings.branchNamePrefix).toBe("mw");
            expect(raw.settings.ghqCloneLayout).toBe(DEFAULT_SERVER_SETTINGS.ghqCloneLayout);
          }

          // Fleet first-join reads this raw path before the settings service. A legacy persisted
          // opt-out must still be normalized before it can be seeded into an empty fleet.
          NodeFS.writeFileSync(
            settingsPath,
            JSON.stringify({ threadGroupsEnabled: false }),
            "utf8",
          );
          const legacyGroups = yield* ServerSettingsModule.readRawPersistedSettings;
          expect(legacyGroups.status).toBe("ok");
          if (legacyGroups.status === "ok") {
            expect(legacyGroups.settings.threadGroupsEnabled).toBe(true);
          }

          NodeFS.writeFileSync(settingsPath, "{ invalid json", "utf8");
          const corrupt = yield* ServerSettingsModule.readRawPersistedSettings;
          expect(corrupt.status).toBe("error");
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.merge(
              ServerConfig.layerTest(dir, dir),
              ServerSettingsModule.layerTest({}, managedPolicy),
            ).pipe(Layer.provideMerge(NodeServices.layer)),
          ),
        );
      }),
  );

  it.effect(
    "FleetFeedHttp poke route enforces feed-only bearer auth and rejects browser Origin",
    () =>
      Effect.gen(function* () {
        const pokes: Array<{ readonly sha?: string | null }> = [];
        const mockFleetService = Layer.succeed(
          FleetService.FleetService,
          FleetService.FleetService.of({
            notifySettings: () => Effect.die("unused"),
            readPeerUsage: () => Effect.die("unused"),
            search: () => Effect.die("unused"),
            searchLocalIndex: () => Effect.die("unused"),
            status: () => Effect.die("unused"),
            updateConfig: () => Effect.die("unused"),
            syncNow: () => Effect.die("unused"),
            getLocalFeed: () => Effect.die("unused"),
            listRepos: () => Effect.die("unused"),
            listLocalRepos: () => Effect.die("unused"),
            upsertRepo: () => Effect.die("unused"),
            importReposJson: () => Effect.die("unused"),
            ensureRepo: () => Effect.die("unused"),
            previewCloneDestination: () => Effect.die("unused"),
          }),
        );
        const mockAuth = Layer.succeed(
          EnvironmentAuth.EnvironmentAuth,
          EnvironmentAuth.EnvironmentAuth.of({
            getDescriptor: () => Effect.die("unused"),
            getSessionState: () => Effect.die("unused"),
            createBrowserSession: () => Effect.die("unused"),
            exchangeBootstrapCredentialForAccessToken: () => Effect.die("unused"),
            renewAccessToken: () => Effect.die("unused"),
            createPairingLink: () => Effect.die("unused"),
            issueConnectCredential: () => Effect.die("unused"),
            approveConnectDevice: () => Effect.die("unused"),
            connectRequestsShowingCode: () => Effect.die("unused"),
            connectDevicesShowingCode: () => Effect.die("unused"),
            listConnectDevices: () => Effect.die("unused"),
            revokeConnectDevice: () => Effect.die("unused"),
            issuePairingCredential: () => Effect.die("unused"),
            issueStartupPairingCredential: () => Effect.die("unused"),
            listPairingLinks: () => Effect.die("unused"),
            revokePairingLink: () => Effect.die("unused"),
            issueSession: () => Effect.die("unused"),
            listSessions: () => Effect.die("unused"),
            revokeSession: () => Effect.die("unused"),
            listClientSessions: () => Effect.die("unused"),
            revokeClient: () => Effect.die("unused"),
            revokeClientSession: () => Effect.die("unused"),
            revokeOtherClientSessions: () => Effect.die("unused"),
            authenticateHttpRequest: () => Effect.die("unused"),
            authenticateWebSocketUpgrade: () => Effect.die("unused"),
            issueWebSocketTicket: () => Effect.die("unused"),
            issueStartupPairingUrl: () => Effect.die("unused"),
            revokeMcpClientToken: () => Effect.die("unused"),
            otherSessionRevocationCount: Effect.die("unused"),
            issueMcpClientSession: () => Effect.die("unused"),
            consumeMcpApprovalCode: () => Effect.die("unused"),
            authenticateMcpClient: () => Effect.die("peer-link auth must not run on feedOnly poke"),
          }),
        );
        const mockProfile = Layer.succeed(
          FleetProfileService.FleetProfileService,
          FleetProfileService.FleetProfileService.of({
            usageHostState: Effect.die("unused"),
            usageHostChanges: Stream.die("unused"),
            hubRoutingState: Effect.die("unused"),
            hubRoutingChanges: Stream.die("unused"),
            codexAccounts: () => Effect.die("unused"),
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
            fleetChanges: Stream.die("unused"),
            reportAutoLinkStatuses: () => Effect.die("unused"),
            mintRemotePairing: () => Effect.die("unused"),
            verifyOwnerToken: () => Effect.die("unused"),
            checkAuthFence: () => Effect.die("unused"),
            issueFeedToken: () => Effect.die("unused"),
            verifyFeedToken: (token) => Effect.succeed(token === "valid-feed-token"),
          }),
        );
        const mockFleetSettings = Layer.succeed(
          FleetSettingsService.FleetSettingsService,
          FleetSettingsService.FleetSettingsService.of({
            getSnapshot: () => Effect.die("unused"),
            syncNow: () => Effect.die("unused"),
            setOverride: () => Effect.die("unused"),
            reset: () => Effect.die("unused"),
            resolveJoin: () => Effect.die("unused"),
            isKeyLocallyOverridden: () => Effect.die("unused"),
            snapshotChanges: Stream.die("unused"),
            handlePoke: (payload) =>
              Effect.sync(() => {
                pokes.push(payload);
              }),
          }),
        );

        const webHandler = HttpRouter.toWebHandler(
          FleetFeedHttp.layer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                mockFleetService,
                mockAuth,
                mockProfile,
                mockFleetSettings,
                ServerSettingsModule.layerTest(),
                NodeServices.layer,
              ),
            ),
          ),
          { disableLogger: true },
        );

        try {
          const noAuth = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(`http://localhost${MTALK_FLEET_SETTINGS_POKE_ROUTE}`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ sha: "sha-1" }),
              }),
            ),
          );
          expect(noAuth.status).toBe(401);

          const wrongToken = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(`http://localhost${MTALK_FLEET_SETTINGS_POKE_ROUTE}`, {
                method: "POST",
                headers: {
                  authorization: "Bearer peer-link-token",
                  "content-type": "application/json",
                },
                body: JSON.stringify({ sha: "sha-1" }),
              }),
            ),
          );
          expect(wrongToken.status).toBe(401);

          const withOrigin = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(`http://localhost${MTALK_FLEET_SETTINGS_POKE_ROUTE}`, {
                method: "POST",
                headers: {
                  authorization: "Bearer valid-feed-token",
                  origin: "https://evil.example",
                  "content-type": "application/json",
                },
                body: JSON.stringify({ sha: "sha-1" }),
              }),
            ),
          );
          expect(withOrigin.status).toBe(403);

          const ok = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(`http://localhost${MTALK_FLEET_SETTINGS_POKE_ROUTE}`, {
                method: "POST",
                headers: {
                  authorization: "Bearer valid-feed-token",
                  "content-type": "application/json",
                },
                body: JSON.stringify({ sha: "sha-9" }),
              }),
            ),
          );
          expect(ok.status).toBe(200);
          expect(pokes).toEqual([{ sha: "sha-9" }]);
        } finally {
          yield* Effect.promise(() => webHandler.dispose());
        }
      }),
  );
});
