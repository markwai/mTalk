import { LEGACY_CLONE_ROOT } from "@t3tools/shared/legacyIdentity";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Local git clone test fixture.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Local git clone test fixture.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Local git clone test fixture.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  EnvironmentId,
  EventId,
  ProjectId,
  SourceControlRepositoryError,
  SourceControlProviderKind,
  type ProjectCloneSnapshot,
  ThreadId,
  type FleetFeedThread,
  type FleetFeedItem,
  type FleetFeedQuery,
  FleetUsageReading,
  type PeerLink,
  ProviderDriverKind,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "@effect/vitest";

import { FleetIndexDb, buildSafeFtsQuery, resolveDefaultCloneRoot } from "./FleetIndexDb.ts";
import { normalizeRepoIdentifier, fleetRepositoryIdentity } from "./FleetRepository.ts";
import { scanLocalState, summarizeToolTurnItem } from "./FleetIndexer.ts";
import { parseReposJsonText, resolveCloneDestination } from "./FleetService.ts";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";
import * as FleetMcpToolkit from "./FleetMcpToolkit.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as VcsStatusBroadcaster from "../../vcs/VcsStatusBroadcaster.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as FleetProfileService from "../remote/FleetProfileService.ts";
import * as FleetService from "./FleetService.ts";

const encodeUsageWire = Schema.encodeSync(Schema.toCodecJson(FleetUsageReading));
const peerEnv = EnvironmentId.make("peer");
const localEnv = EnvironmentId.make("local");
const timestamp = (n: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2026, 11, 1, 0, 0, n)));

it("keeps the legacy clone root when it already exists", () => {
  expect(resolveDefaultCloneRoot(true)).toBe(LEGACY_CLONE_ROOT);
  expect(resolveDefaultCloneRoot(false)).toBe("~/Velo");
});
const thread = (id: number, updatedAt = timestamp(id)): FleetFeedThread => ({
  threadId: ThreadId.make(`thread:${id.toString().padStart(5, "0")}`),
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  repository: null,
  title: `Thread ${id}`,
  branch: null,
  archived: false,
  settled: false,
  createdAt: updatedAt,
  updatedAt,
});
const item = (id: number, updatedAt = timestamp(id)): FleetFeedItem => ({
  itemId: `msg:${id.toString().padStart(5, "0")}`,
  threadId: thread(id % 600).threadId,
  source: "user",
  text: `Message ${id}`,
  createdAt: updatedAt,
  updatedAt,
});
function seed(
  db: FleetIndexDb,
  environmentId: string,
  threads: FleetFeedThread[],
  items: FleetFeedItem[],
  isLocal = true,
) {
  db.ingestFeed({
    environmentId,
    label: environmentId,
    isLocal,
    syncedAt: timestamp(4000),
    nextCursor: null,
    threads,
    items,
    repos: [],
  });
}
const hostChoice = (environmentId: EnvironmentId | null) => ({
  version: 1 as const,
  environmentId,
  label: environmentId,
  savedAt: timestamp(1),
});
const publishedPeer = (environmentId: EnvironmentId, url = "https://peer.example") => ({
  version: 1 as const,
  environmentId,
  label: environmentId === peerEnv ? "Peer" : environmentId,
  platform: "darwin",
  endpoints: [{ kind: "cloudflare" as const, url }],
  updatedAt: timestamp(1),
});
// The fleet profile as the search host reads it: this Mac is the host and one peer is published.
let fleetView: FleetProfileService.FleetSearchHostView;
let mintedFeedCredentials: Array<{ targetBaseUrl: string; expectedEnvironmentId: EnvironmentId }>;
let mintFailure: FleetProfileService.FeedPurposeUnsupported | null;
// Which environment each host's public descriptor names, and the probes made of it.
let answeringAs: Map<string, EnvironmentId>;
let probes: string[];
const resetFleetView = () => {
  fleetView = {
    localEnvironmentId: localEnv,
    searchHost: hostChoice(localEnv),
    fleetKnown: true,
    searchHostKnown: true,
    environments: [publishedPeer(localEnv, "https://local.example"), publishedPeer(peerEnv)],
  };
  mintedFeedCredentials = [];
  mintFailure = null;
  answeringAs = new Map([["peer.example", peerEnv]]);
  probes = [];
};
resetFleetView();
const serviceDependencies = Layer.mergeAll(
  ProjectStore.layer,
  Layer.mock(ProjectService.ProjectService)({
    create: () => Effect.die("Unexpected project creation"),
    update: () => Effect.die("Unexpected project update"),
  }),
  Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
  Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
    invalidate: () => Effect.void,
    request: () => Effect.void,
  }),
  Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
    refreshStatus: () =>
      Effect.succeed({
        isRepo: false,
        hasPrimaryRemote: false,
        isDefaultRef: false,
        refName: null,
        hasWorkingTreeChanges: false,
        workingTree: { files: [], insertions: 0, deletions: 0 },
        hasUpstream: false,
        aheadCount: 0,
        behindCount: 0,
        pr: null,
      }),
  }),
  Layer.mock(ServerSettings.ServerSettingsService)({
    getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, addProjectBaseDirectory: "~/Code" }),
  }),
  Layer.mock(ServerEnvironment.ServerEnvironment)({
    getDescriptor: Effect.succeed({
      environmentId: localEnv,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "test",
      capabilities: { repositoryIdentity: true },
    }),
  }),
  Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
    resolve: () => Effect.succeed(null),
  }),
  Layer.mock(FleetProfileService.FleetProfileService)({
    searchHostView: Effect.sync(() => fleetView),
    mintFeedCredential: (input) =>
      mintFailure
        ? Effect.fail(mintFailure)
        : Effect.sync(() => {
            mintedFeedCredentials.push(input);
            return {
              environmentId: input.expectedEnvironmentId,
              label: "Feed",
              pairingCode: `feed-token-${mintedFeedCredentials.length}`,
              expiresAt: timestamp(9000),
            };
          }),
  }),
).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerConfig.layerTest("/test", { prefix: "mtalk-fleet-test-" })),
  Layer.provideMerge(NodeServices.layer),
);

/** Answers each Mac's public descriptor from `answeringAs`, then hands other requests on. */
const answering =
  (handler: typeof fetch): typeof fetch =>
  async (url, init) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === "/.well-known/t3/environment") {
      probes.push(parsed.origin);
      const environmentId = answeringAs.get(parsed.host);
      return environmentId
        ? Response.json({ environmentId, label: environmentId })
        : new Response("not found", { status: 404 });
    }
    return handler(url, init);
  };
const makeFleet = (options: FleetService.FleetServiceOptions) =>
  FleetService.make({
    ...options,
    ...(options.fetchFn ? { fetchFn: answering(options.fetchFn) } : {}),
    defaultCloneRoot: options.defaultCloneRoot ?? resolveDefaultCloneRoot(false),
  });
const peerPage = (threads = [thread(1)], items = [item(1)]) =>
  Response.json({
    environmentId: peerEnv,
    label: "Peer",
    generatedAt: timestamp(5000),
    nextCursor: timestamp(1),
    threads,
    items,
    repos: [],
  });

const withServices = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  Effect.sync(resetFleetView).pipe(
    Effect.andThen(program),
    Effect.provide(serviceDependencies),
    Effect.scoped,
  );

const registerProject = Effect.fn("test.registerProject")(function* (
  id: string,
  workspaceRoot = `/code/${id}`,
) {
  const store = yield* ProjectStore.ProjectStoreV2;
  const projectId = ProjectId.make(id);
  yield* store.apply({
    sequence: 0,
    eventId: EventId.make(`created:${id}`),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: timestamp(0),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: id,
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: timestamp(0),
      updatedAt: timestamp(0),
    },
  });
  return projectId;
});
const failedClone = (projectId: ProjectId): ProjectCloneSnapshot => ({
  projectId,
  remoteUrl: "https://github.com/acme/app.git",
  destinationPath: `/code/${projectId}`,
  repository: null,
  phase: "failed",
  stage: "connecting",
  percent: null,
  detail: null,
  error: "fatal: authentication failed",
  startedAt: timestamp(0),
  endedAt: timestamp(1),
  sequence: 1,
});

describe("fleet regression proof", () => {
  it.each([false, true])(
    "pages 600 threads and 3000 items without losing skewed or tied timestamps (ties=%s)",
    (ties) => {
      const source = new FleetIndexDb(":memory:");
      const mirror = new FleetIndexDb(":memory:");
      try {
        seed(
          source,
          peerEnv,
          Array.from({ length: 600 }, (_, n) => thread(n, timestamp(ties ? 1 : 3000 + n))),
          Array.from({ length: 3000 }, (_, n) => item(n, timestamp(ties ? 1 : n))),
        );
        let cursors: Pick<FleetFeedQuery, "threadCursor" | "itemCursor"> = {};
        for (let pages = 0; pages < 10; pages++) {
          const page = source.exportLocalFeed({
            localEnvironmentId: peerEnv,
            localLabel: "Peer",
            since: mirror.getPeerCursor(peerEnv),
            ...cursors,
            limit: 500,
            generatedAt: timestamp(5000),
          });
          mirror.ingestFeed({ ...page, isLocal: false, syncedAt: timestamp(5000) });
          cursors = {
            threadCursor: page.threadCursor ?? null,
            itemCursor: page.itemCursor ?? null,
          };
          if (!page.threadsHasMore && !page.itemsHasMore) break;
        }
        const status = mirror.getStatus(localEnv, "Local");
        expect({ threads: status.totalThreads, items: status.totalItems }).toEqual({
          threads: 600,
          items: 3000,
        });
        const end = source.exportLocalFeed({
          localEnvironmentId: peerEnv,
          localLabel: "Peer",
          since: mirror.getPeerCursor(peerEnv),
          ...cursors,
          limit: 500,
          generatedAt: timestamp(5000),
        });
        expect(end.threads).toHaveLength(0);
        expect(end.items).toHaveLength(0);
      } finally {
        source.close();
        mirror.close();
      }
    },
  );

  it("advances a legacy feed to the older list end when either list is full", () => {
    const mirror = new FleetIndexDb(":memory:");
    try {
      const payload = {
        environmentId: peerEnv,
        label: "Peer",
        generatedAt: timestamp(5000),
        nextCursor: timestamp(3599),
        repos: [],
        threads: Array.from({ length: 500 }, (_, n) => thread(n, timestamp(3100 + n))),
        items: Array.from({ length: 2000 }, (_, n) => item(n)),
      };
      expect(mirror.ingestPeerPage(payload, timestamp(5000))).toBe(true);
      expect(mirror.getPeerCursor(peerEnv)).toBe(timestamp(1998));
      expect(
        mirror.ingestPeerPage(
          { ...payload, threads: [], items: [item(2999)], nextCursor: timestamp(2999) },
          timestamp(5001),
        ),
      ).toBe(false);
      expect(mirror.getPeerCursor(peerEnv)).toBe(timestamp(2999));
    } finally {
      mirror.close();
    }
  });

  it("keeps an oversized legacy timestamp boundary pending until the peer supports tie-breakers", () => {
    const source = new FleetIndexDb(":memory:");
    const mirror = new FleetIndexDb(":memory:");
    try {
      seed(
        source,
        peerEnv,
        [thread(0, timestamp(2))],
        Array.from({ length: 3000 }, (_, n) => item(n, timestamp(1))),
      );
      const page = source.exportLocalFeed({
        localEnvironmentId: peerEnv,
        localLabel: "Peer",
        since: null,
        limit: 500,
        generatedAt: timestamp(5000),
      });
      const {
        threadCursor: _thread,
        itemCursor: _item,
        threadsHasMore: _threadsMore,
        itemsHasMore: _itemsMore,
        ...legacy
      } = page;
      expect(mirror.ingestPeerPage({ ...legacy, nextCursor: timestamp(2) }, timestamp(5000))).toBe(
        true,
      );
      expect(mirror.getPeerCursor(peerEnv)).toBeNull();
      for (let n = 0; n < 3; n++) {
        const upgraded = source.exportLocalFeed({
          localEnvironmentId: peerEnv,
          localLabel: "Peer",
          since: mirror.getPeerCursor(peerEnv),
          ...mirror.getPeerFeedCursors(peerEnv),
          limit: 500,
          generatedAt: timestamp(5000),
        });
        if (!mirror.ingestPeerPage(upgraded, timestamp(5000))) break;
      }
      expect(mirror.getStatus(localEnv, "Local").totalItems).toBe(3000);
    } finally {
      source.close();
      mirror.close();
    }
  });

  it("counts only mirrored data and evicts oldest rows of the largest peer first", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-fleet-budget-"));
    const db = new FleetIndexDb(NodePath.join(dir, "index.sqlite"));
    try {
      seed(db, localEnv, [thread(0)], [{ ...item(0), text: "local".repeat(500_000) }]);
      seed(db, peerEnv, [thread(0)], [item(0, timestamp(10)), item(1, timestamp(11))], false);
      const smallEnv = EnvironmentId.make("small");
      seed(db, smallEnv, [thread(0)], [item(0)], false);
      expect(db.getDbBytes()).toBeGreaterThan(1024 * 1024);
      expect(db.enforceDiskBudget(1024 * 1024)).toBe(0);
      const mirroredBytes = db.getMirroredBytes();
      expect(db.enforceDiskBudget(mirroredBytes)).toBe(0);
      expect(db.enforceDiskBudget(mirroredBytes - 1)).toBe(1);
      const status = db.getStatus(localEnv, "Local");
      expect(status.peers.find((p) => p.environmentId === localEnv)?.itemCount).toBe(1);
      expect(status.peers.find((p) => p.environmentId === smallEnv)?.itemCount).toBe(1);
      expect(
        db
          .exportLocalFeed({
            localEnvironmentId: peerEnv,
            localLabel: "Peer",
            since: null,
            limit: 500,
            generatedAt: timestamp(5000),
          })
          .items.map((i) => i.itemId),
      ).toEqual([item(1).itemId]);
      expect(status.peers.find((p) => p.environmentId === peerEnv)?.oldestItemAt).toBe(
        timestamp(11),
      );
    } finally {
      db.close();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps explicit cap overrides and can fully prune mirrored titles and FTS rows", () => {
    const db = new FleetIndexDb(":memory:");
    try {
      expect(db.getConfig().maxMirrorBytes).toBe(2 * 1024 ** 3);
      db.updateConfig({ maxMirrorBytes: 100 * 1024 ** 2 });
      expect(db.getConfig().maxMirrorBytes).toBe(100 * 1024 ** 2);
      seed(db, peerEnv, [thread(0)], [item(0)], false);
      seed(db, localEnv, [thread(0)], [item(0)]);
      expect(db.enforceDiskBudget(0)).toBe(2);
      expect(db.getMirroredBytes()).toBe(0);
      expect(db.getStatus(localEnv, "Local").totalThreads).toBe(1);
      expect(db.search({ query: "Message", includeLocal: false }, localEnv)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it.effect("uses origin's host/owner/repo for a real fork resolved with upstream as primary", () =>
    Effect.gen(function* () {
      const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-fleet-fork-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(cwd, { recursive: true, force: true })),
      );
      NodeChildProcess.execFileSync("git", ["init", cwd], { stdio: "ignore" });
      NodeChildProcess.execFileSync("git", [
        "-C",
        cwd,
        "remote",
        "add",
        "origin",
        "https://github.com/markwai/mTalk.git",
      ]);
      NodeChildProcess.execFileSync("git", [
        "-C",
        cwd,
        "remote",
        "add",
        "upstream",
        "https://github.com/pingdotgg/t3code.git",
      ]);
      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);
      expect(identity?.locator.remoteName).toBe("upstream");
      const projects = yield* ProjectStore.ProjectStoreV2;
      const projectId = ProjectId.make("fork-project");
      yield* projects.apply({
        sequence: 0,
        eventId: EventId.make("created:fork"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: timestamp(0),
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "Fork",
          workspaceRoot: cwd,
          defaultModelSelection: null,
          scripts: [],
          createdAt: timestamp(0),
          updatedAt: timestamp(0),
        },
      });
      const snapshot = yield* scanLocalState({ since: null });
      expect(snapshot.repos.map((repo) => repo.repository)).toEqual(["markwai/mtalk"]);

      expect(fleetRepositoryIdentity(identity)).toEqual({
        repository: "markwai/mtalk",
        remoteUrl: "https://github.com/markwai/mTalk.git",
      });
      expect(normalizeRepoIdentifier("https://gitlab.com/markwai/mTalk.git")).toBe(
        "gitlab.com/markwai/mtalk",
      );
    }).pipe(
      Effect.provide(
        RepositoryIdentityResolver.layer.pipe(Layer.provideMerge(serviceDependencies)),
      ),
      Effect.scoped,
    ),
  );

  it.effect(
    "catches up in one sync, persists independent cursors, and stops at 20 pages per cycle",
    () =>
      withServices(
        Effect.gen(function* () {
          const source = new FleetIndexDb(":memory:");
          yield* Effect.addFinalizer(() => Effect.sync(() => source.close()));
          seed(
            source,
            peerEnv,
            Array.from({ length: 600 }, (_, n) => thread(n, timestamp(3000 + n))),
            Array.from({ length: 3000 }, (_, n) => item(n)),
          );
          let requests = 0;
          let neverCaughtUp = false;
          const service = yield* makeFleet({
            dbPath: ":memory:",
            startBackgroundLoop: false,
            fetchFn: async (url) => {
              requests++;
              const params = new URL(String(url)).searchParams;
              const payload = source.exportLocalFeed({
                localEnvironmentId: peerEnv,
                localLabel: "Peer",
                since: params.get("since"),
                limit: 500,
                generatedAt: timestamp(5000),
                ...(params.has("threadCursor")
                  ? { threadCursor: JSON.parse(params.get("threadCursor")!) }
                  : {}),
                ...(params.has("itemCursor")
                  ? { itemCursor: JSON.parse(params.get("itemCursor")!) }
                  : {}),
              });
              return Response.json(neverCaughtUp ? { ...payload, threadsHasMore: true } : payload);
            },
          });
          expect((yield* service.syncNow()).syncedPeers).toBe(1);
          expect(requests).toBe(2);
          const status = yield* service.status();
          expect(status.totalThreads).toBe(600);
          expect(status.totalItems).toBe(3000);
          expect((yield* service.search({ query: "Thread 599" })).matches[0]?.threadId).toBe(
            thread(599).threadId,
          );
          neverCaughtUp = true;
          requests = 0;
          yield* service.syncNow();
          expect(requests).toBe(20);
        }),
      ),
  );

  it.effect(
    "the search host finds peers in the fleet profile and pulls with a feed token, minting again after a 401",
    () =>
      withServices(
        Effect.gen(function* () {
          const authorizations: Array<string | null> = [];
          let refuseNext = false;
          const service = yield* makeFleet({
            dbPath: ":memory:",
            startBackgroundLoop: false,
            fetchFn: async (url, init) => {
              expect(String(url)).toMatch(/^https:\/\/peer\.example\/api\/velo\/fleet\/feed/);
              authorizations.push(new Headers(init?.headers).get("authorization"));
              if (refuseNext) {
                refuseNext = false;
                return new Response("{}", { status: 401 });
              }
              return Response.json({
                environmentId: peerEnv,
                label: "Peer",
                generatedAt: timestamp(5000),
                nextCursor: timestamp(1),
                threads: [thread(1)],
                items: [item(1)],
                repos: [],
              });
            },
          });
          expect(yield* service.syncNow()).toMatchObject({ syncedPeers: 1, failedPeers: 0 });
          expect(mintedFeedCredentials).toEqual([
            { targetBaseUrl: "https://peer.example", expectedEnvironmentId: peerEnv },
          ]);
          expect(authorizations).toEqual(["Bearer feed-token-1"]);

          refuseNext = true;
          expect(yield* service.syncNow()).toMatchObject({ syncedPeers: 1, failedPeers: 0 });
          expect(mintedFeedCredentials).toHaveLength(2);
          expect(authorizations.slice(1)).toEqual(["Bearer feed-token-1", "Bearer feed-token-2"]);

          const status = yield* service.status();
          expect(status.isSearchHost).toBe(true);
          expect(status.searchHost?.environmentId).toBe(localEnv);
          const peer = status.peers.find((entry) => entry.environmentId === peerEnv);
          expect(peer).toMatchObject({ label: "Peer", reachable: true, lastError: null });
          expect(peer?.threadCount).toBe(1);
          expect(peer?.itemCount).toBe(1);
        }),
      ),
  );

  it.effect(
    "falls back from /api/velo/fleet/feed to /api/mtalk/fleet/feed when an older peer answers with a 200 text/html SPA catch-all",
    () =>
      withServices(
        Effect.gen(function* () {
          const requestedPaths: Array<string> = [];
          const service = yield* makeFleet({
            dbPath: ":memory:",
            startBackgroundLoop: false,
            fetchFn: async (url) => {
              const pathname = new URL(String(url)).pathname;
              requestedPaths.push(pathname);
              if (pathname === "/api/velo/fleet/feed") {
                return new Response("<!doctype html><html></html>", {
                  status: 200,
                  headers: { "content-type": "text/html; charset=utf-8" },
                });
              }
              return Response.json({
                environmentId: peerEnv,
                label: "Peer",
                generatedAt: timestamp(5000),
                nextCursor: timestamp(1),
                threads: [thread(1)],
                items: [item(1)],
                repos: [],
              });
            },
          });
          expect(yield* service.syncNow()).toMatchObject({ syncedPeers: 1, failedPeers: 0 });
          expect(requestedPaths).toEqual(["/api/velo/fleet/feed", "/api/mtalk/fleet/feed"]);
        }),
      ),
  );

  it.effect("a Mac that is not the search host stops mirroring and drops mirrored rows", () =>
    withServices(
      Effect.gen(function* () {
        let requests = 0;
        const service = yield* makeFleet({
          dbPath: ":memory:",
          startBackgroundLoop: false,
          fetchFn: async (url) => {
            if (new URL(String(url)).pathname !== "/api/velo/fleet/feed") {
              return Response.json({ matches: [], indexUpdatedAt: timestamp(5000) });
            }
            requests++;
            return peerPage();
          },
        });
        yield* service.syncNow();
        expect(requests).toBe(1);
        expect((yield* service.search({ query: "Message" })).matches).toHaveLength(1);

        fleetView = { ...fleetView, searchHost: hostChoice(peerEnv) };
        expect(yield* service.syncNow()).toMatchObject({ syncedPeers: 0, failedPeers: 0 });
        expect(requests).toBe(1);
        const status = yield* service.status();
        expect(status.isSearchHost).toBe(false);
        expect(status.searchHost?.environmentId).toBe(peerEnv);
        expect(status.peers.map((entry) => entry.environmentId)).not.toContain(peerEnv);
        expect((yield* service.search({ query: "Message" })).matches).toHaveLength(0);

        // No search host at all: nobody mirrors.
        fleetView = { ...fleetView, searchHost: hostChoice(null) };
        yield* service.syncNow();
        expect(requests).toBe(1);
      }),
    ),
  );

  it.effect("drops a Mac that left the fleet and reports a peer with no address", () =>
    withServices(
      Effect.gen(function* () {
        const service = yield* makeFleet({
          dbPath: ":memory:",
          startBackgroundLoop: false,
          fetchFn: async () =>
            Response.json({
              environmentId: peerEnv,
              label: "Peer",
              generatedAt: timestamp(5000),
              nextCursor: timestamp(1),
              threads: [thread(1)],
              items: [item(1)],
              repos: [],
            }),
        });
        yield* service.syncNow();
        const away = EnvironmentId.make("away");
        fleetView = {
          ...fleetView,
          environments: [
            publishedPeer(localEnv, "https://local.example"),
            { ...publishedPeer(away), endpoints: [] },
          ],
        };
        expect(yield* service.syncNow()).toMatchObject({ syncedPeers: 0, failedPeers: 1 });
        const peers = (yield* service.status()).peers;
        expect(peers.map((entry) => entry.environmentId)).not.toContain(peerEnv);
        expect(peers.find((entry) => entry.environmentId === away)).toMatchObject({
          reachable: false,
          lastError: "This Mac publishes no address",
        });
      }),
    ),
  );

  it.effect(
    "drains skewed pages from a legacy peer whose cursor advances to the newer list end",
    () =>
      withServices(
        Effect.gen(function* () {
          const source = new FleetIndexDb(":memory:");
          yield* Effect.addFinalizer(() => Effect.sync(() => source.close()));
          seed(
            source,
            peerEnv,
            Array.from({ length: 600 }, (_, n) => thread(n, timestamp(3000 + n))),
            Array.from({ length: 3000 }, (_, n) => item(n)),
          );
          const service = yield* makeFleet({
            dbPath: ":memory:",
            startBackgroundLoop: false,
            fetchFn: async (url) => {
              const page = source.exportLocalFeed({
                localEnvironmentId: peerEnv,
                localLabel: "Peer",
                since: new URL(String(url)).searchParams.get("since"),
                limit: 500,
                generatedAt: timestamp(5000),
              });
              const ends = [...page.threads, ...page.items].map((row) => row.updatedAt).sort();
              return Response.json({
                environmentId: page.environmentId,
                label: page.label,
                generatedAt: page.generatedAt,
                nextCursor: ends.at(-1) ?? page.nextCursor,
                threads: page.threads,
                items: page.items,
                repos: page.repos,
              });
            },
          });
          yield* service.syncNow();
          const status = yield* service.status();
          expect(status.totalThreads).toBe(600);
          expect(status.totalItems).toBe(3000);
        }),
      ),
  );

  it.effect("reads changed pull intervals on subsequent cycles", () =>
    withServices(
      Effect.gen(function* () {
        let requests = 0;
        const service = yield* makeFleet({
          dbPath: ":memory:",
          fetchFn: async () => {
            requests++;
            return Response.json({
              environmentId: peerEnv,
              label: "Peer",
              generatedAt: timestamp(5000),
              nextCursor: timestamp(1),
              threads: [thread(0)],
              items: [item(0)],
              repos: [],
            });
          },
        });
        yield* TestClock.adjust("3 seconds");
        const initial = requests;
        expect(initial).toBeGreaterThan(0);
        yield* TestClock.adjust("30 seconds");
        yield* service.updateConfig({ syncIntervalSeconds: 15 });
        yield* TestClock.adjust("30 seconds");
        expect(requests).toBe(initial + 1);
        yield* TestClock.adjust("15 seconds");
        expect(requests).toBe(initial + 2);
      }),
    ),
  );

  it.effect("reports real sync time through search even with no local rows", () =>
    withServices(
      Effect.gen(function* () {
        const service = yield* makeFleet({
          dbPath: ":memory:",
          startBackgroundLoop: false,
        });
        yield* service.syncNow();
        const first = yield* service.search({ query: "Message" });
        yield* TestClock.adjust("30 seconds");
        expect((yield* service.search({ query: "Message" })).indexUpdatedAt).toBe(
          first.indexUpdatedAt,
        );
      }),
    ),
  );

  it("resumes separate cursors after restarting the mirror without skipping the remaining page", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-fleet-resume-"));
    const path = NodePath.join(dir, "index.sqlite");
    const source = new FleetIndexDb(":memory:");
    let mirror = new FleetIndexDb(path);
    try {
      seed(
        source,
        peerEnv,
        Array.from({ length: 600 }, (_, n) => thread(n, timestamp(3000 + n))),
        Array.from({ length: 3000 }, (_, n) => item(n)),
      );
      const next = () =>
        source.exportLocalFeed({
          localEnvironmentId: peerEnv,
          localLabel: "Peer",
          since: mirror.getPeerCursor(peerEnv),
          ...mirror.getPeerFeedCursors(peerEnv),
          limit: 500,
          generatedAt: timestamp(5000),
        });
      expect(mirror.ingestPeerPage(next(), timestamp(5000))).toBe(true);
      mirror.close();
      mirror = new FleetIndexDb(path);
      expect(mirror.ingestPeerPage(next(), timestamp(5001))).toBe(false);
      expect(mirror.getStatus(localEnv, "Local").totalItems).toBe(3000);
      expect(mirror.getStatus(localEnv, "Local").totalThreads).toBe(600);
    } finally {
      source.close();
      mirror.close();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports the stored index time instead of the time it is queried", () => {
    const db = new FleetIndexDb(":memory:");
    try {
      seed(db, localEnv, [thread(0)], [item(0)]);
      expect(db.getIndexUpdatedAt()).toBe(timestamp(4000));
      expect(db.getIndexUpdatedAt()).toBe(timestamp(4000));
    } finally {
      db.close();
    }
  });
});

describe("Velo FleetIndexDb & Mirror Sync", () => {
  it("indexes titles, messages, tool calls, and archived/settled threads with safe FTS5 queries", () => {
    const db = new FleetIndexDb(":memory:");
    try {
      const localEnv = EnvironmentId.make("env-local-mac");
      const thread1 = ThreadId.make("thread-live-1");
      const thread2 = ThreadId.make("thread-archived-2");
      const proj1 = ProjectId.make("proj-1");

      db.ingestFeed({
        environmentId: localEnv,
        label: "Studio Mac",
        isLocal: true,
        syncedAt: "2026-12-03T01:00:00.000Z",
        nextCursor: "2026-12-03T01:00:00.000Z",
        threads: [
          {
            threadId: thread1,
            projectId: proj1,
            projectTitle: "mtalk",
            repository: "acme/mtalk",
            title: "Refactor audio pipeline",
            branch: "feat/audio",
            archived: false,
            settled: false,
            createdAt: "2026-12-03T00:00:00.000Z",
            updatedAt: "2026-12-03T00:55:00.000Z",
          },
          {
            threadId: thread2,
            workstreamLead: true,
            projectId: proj1,
            projectTitle: "mtalk",
            repository: "acme/mtalk",
            title: "Legacy SQLite migration cleanup",
            branch: "main",
            archived: true,
            settled: true,
            createdAt: "2026-11-20T00:00:00.000Z",
            updatedAt: "2026-11-21T00:00:00.000Z",
          },
        ],
        items: [
          {
            itemId: "msg:1",
            threadId: thread1,
            source: "user",
            text: "Please optimize the Opus encoder latency for low-bandwidth calls.",
            createdAt: "2026-12-03T00:10:00.000Z",
            updatedAt: "2026-12-03T00:10:00.000Z",
          },
          {
            itemId: "tool:1",
            threadId: thread1,
            source: "tool",
            text: "command_execution · cargo test --package opus_codec --release",
            createdAt: "2026-12-03T00:20:00.000Z",
            updatedAt: "2026-12-03T00:20:00.000Z",
          },
          {
            itemId: "msg:2",
            threadId: thread2,
            source: "assistant",
            text: "Removed stale WAL checkpoint triggers in archived cleanup.",
            createdAt: "2026-11-21T00:00:00.000Z",
            updatedAt: "2026-11-21T00:00:00.000Z",
          },
        ],
        repos: [
          {
            repository: "acme/mtalk",
            remoteUrl: "https://github.com/acme/mtalk.git",
            title: "mtalk",
            defaultBranch: "main",
            dir: null,
            path: null,
            skip: false,
            projectId: proj1,
            workspaceRoot: "/Users/dev/Documents/mtalk",
          },
        ],
      });

      // Tool-call command search hits thread1 with source="tool"
      const toolHits = db.search({ query: "opus_codec" }, localEnv);
      expect(toolHits).toHaveLength(1);
      expect(toolHits[0]?.threadId).toBe(thread1);
      expect(toolHits[0]?.source).toBe("tool");
      expect(toolHits[0]?.snippet).toContain("opus_codec");

      // Archived & settled thread is searchable by default, excluded when includeArchived=false
      const archivedHits = db.search({ query: "checkpoint triggers" }, localEnv);
      expect(archivedHits).toHaveLength(1);
      expect(archivedHits[0]?.threadId).toBe(thread2);
      expect(archivedHits[0]?.archived).toBe(true);
      expect(archivedHits[0]?.workstreamLead).toBe(true);
      expect(archivedHits[0]?.settled).toBe(true);

      const withoutArchived = db.search(
        { query: "checkpoint triggers", includeArchived: false },
        localEnv,
      );
      expect(withoutArchived).toHaveLength(0);

      // Special punctuation in queries never crashes FTS5
      expect(buildSafeFtsQuery('foo:bar "baz" (qux)*')).toBe('"foobar"* AND "baz"* AND "qux"*');
      expect(() => db.search({ query: 'foo:bar "baz" (qux)*' }, localEnv)).not.toThrow();
    } finally {
      db.close();
    }
  });

  it("mirrors a spoke peer, serves cached snippets when the spoke sleeps, and catches up incrementally without duplicates", () => {
    const mirrorDb = new FleetIndexDb(":memory:");
    const spokeDb = new FleetIndexDb(":memory:");
    try {
      const mirrorEnv = EnvironmentId.make("env-mirror");
      const spokeEnv = EnvironmentId.make("env-spoke");
      const spokeThread = ThreadId.make("thread-spoke-42");
      const spokeProj = ProjectId.make("proj-spoke");

      // Spoke indexes its local thread + repo
      spokeDb.ingestFeed({
        environmentId: spokeEnv,
        label: "Always-On Mini",
        isLocal: true,
        syncedAt: "2026-12-03T01:00:00.000Z",
        nextCursor: "2026-12-03T01:00:00.000Z",
        threads: [
          {
            threadId: spokeThread,
            projectId: spokeProj,
            projectTitle: "billing-service",
            repository: "acme/billing-service",
            title: "Fix Stripe idempotency retry",
            branch: "fix/idempotency",
            archived: false,
            settled: false,
            createdAt: "2026-12-03T00:30:00.000Z",
            updatedAt: "2026-12-03T00:50:00.000Z",
          },
        ],
        items: [
          {
            itemId: "msg:spoke-1",
            threadId: spokeThread,
            source: "assistant",
            text: "Added deterministic idempotency key hashing for webhook replays.",
            createdAt: "2026-12-03T00:45:00.000Z",
            updatedAt: "2026-12-03T00:45:00.000Z",
          },
        ],
        repos: [
          {
            repository: "acme/billing-service",
            remoteUrl: "https://github.com/acme/billing-service.git",
            title: "billing-service",
            defaultBranch: "main",
            dir: null,
            path: null,
            skip: false,
            projectId: spokeProj,
            workspaceRoot: "/Users/dev/Dev/billing-service",
          },
        ],
      });

      // 1. Mirror pulls initial delta from spoke
      const feed1 = spokeDb.exportLocalFeed({
        localEnvironmentId: spokeEnv,
        localLabel: "Always-On Mini",
        since: null,
        limit: 500,
        generatedAt: "2026-12-03T01:05:00.000Z",
      });
      mirrorDb.ingestFeed({
        environmentId: spokeEnv,
        label: feed1.label,
        isLocal: false,
        syncedAt: "2026-12-03T01:05:00.000Z",
        nextCursor: feed1.nextCursor,
        threads: feed1.threads,
        items: feed1.items,
        repos: feed1.repos,
      });

      // Mirror sees spoke's repo in Fleet Repo Catalog
      const catalog = mirrorDb.listRepos();
      expect(catalog.map((r) => r.repository)).toContain("acme/billing-service");
      expect(catalog[0]?.presentOn[0]?.machineLabel).toBe("Always-On Mini");

      // 2. Spoke goes to sleep (unreachable)
      mirrorDb.markPeerUnreachable(spokeEnv, "Always-On Mini", "ECONNREFUSED");

      const asleepHits = mirrorDb.search({ query: "idempotency webhook" }, mirrorEnv);
      expect(asleepHits).toHaveLength(1);
      expect(asleepHits[0]?.machineLabel).toBe("Always-On Mini");
      expect(asleepHits[0]?.reachable).toBe(false);
      expect(asleepHits[0]?.lastSyncedAt).toBe("2026-12-03T01:05:00.000Z");
      expect(asleepHits[0]?.snippet).toContain("idempotency key hashing");

      // 3. Spoke wakes up with a new message, mirror pulls incremental delta
      spokeDb.ingestFeed({
        environmentId: spokeEnv,
        label: "Always-On Mini",
        isLocal: true,
        syncedAt: "2026-12-03T02:00:00.000Z",
        nextCursor: "2026-12-03T02:00:00.000Z",
        threads: [],
        items: [
          {
            itemId: "msg:spoke-2",
            threadId: spokeThread,
            source: "user",
            text: "Verified Prometheus alert threshold after deploy.",
            createdAt: "2026-12-03T01:55:00.000Z",
            updatedAt: "2026-12-03T01:55:00.000Z",
          },
        ],
        repos: [],
      });

      const cursor = mirrorDb.getPeerCursor(spokeEnv);
      const feed2 = spokeDb.exportLocalFeed({
        localEnvironmentId: spokeEnv,
        localLabel: "Always-On Mini",
        since: cursor,
        limit: 500,
        generatedAt: "2026-12-03T02:05:00.000Z",
      });
      expect(feed2.items).toHaveLength(1);
      expect(feed2.items[0]?.itemId).toBe("msg:spoke-2");

      mirrorDb.ingestFeed({
        environmentId: spokeEnv,
        label: feed2.label,
        isLocal: false,
        syncedAt: "2026-12-03T02:05:00.000Z",
        nextCursor: feed2.nextCursor,
        threads: feed2.threads,
        items: feed2.items,
        repos: feed2.repos,
      });

      const awakeHits = mirrorDb.search({ query: "Prometheus alert" }, mirrorEnv);
      expect(awakeHits).toHaveLength(1);
      expect(awakeHits[0]?.reachable).toBe(true);
      expect(awakeHits[0]?.lastSyncedAt).toBe("2026-12-03T02:05:00.000Z");

      // Verify zero duplicate items
      const status = mirrorDb.getStatus(mirrorEnv, "Laptop");
      const spokePeer = status.peers.find((p) => p.environmentId === spokeEnv);
      expect(spokePeer?.threadCount).toBe(1);
      expect(spokePeer?.itemCount).toBe(2);
    } finally {
      mirrorDb.close();
      spokeDb.close();
    }
  });

  it("parses repos.json format, normalizes repo identifiers, and resolves clone paths", () => {
    expect(normalizeRepoIdentifier("github.com/Acme/My-Repo")).toBe("acme/my-repo");
    expect(
      resolveCloneDestination({
        repository: "acme/app",
        addProjectBaseDirectory: "Code",
        config: {
          maxMirrorBytes: 0,
          defaultCloneRoot: "",
          syncIntervalSeconds: 60,
          repoOverrides: [],
        },
      }),
    ).toBe(NodePath.join(NodeOS.homedir(), "Code", "app"));
    expect(normalizeRepoIdentifier("git@github.com:Acme/My-Repo.git")).toBe("acme/my-repo");
    expect(normalizeRepoIdentifier("https://github.com/Acme/My-Repo.git")).toBe("acme/my-repo");
    expect(normalizeRepoIdentifier("Acme/My-Repo")).toBe("acme/my-repo");
    for (const outsideCloneRoot of ["acme/..", "acme/.", "https://example.com/acme/.."]) {
      expect(normalizeRepoIdentifier(outsideCloneRoot)).toBeNull();
    }
    expect(normalizeRepoIdentifier("acme/.dotfiles")).toBe("acme/.dotfiles");
    expect(normalizeRepoIdentifier("dev.azure.com/org/my%20proj/repo")).toBe(
      "dev.azure.com/org/my%20proj/repo",
    );
    const srht = normalizeRepoIdentifier("https://git.sr.ht/~alice/my-repo");
    expect(srht).toBe("git.sr.ht/~alice/my-repo");
    expect(normalizeRepoIdentifier(srht!)).toBe("git.sr.ht/~alice/my-repo");

    const parsed = parseReposJsonText(
      JSON.stringify({
        roots: { laptop: "~/Documents", mini: "~/Dev" },
        repos: [
          { repo: "acme/core-api" },
          { repo: "acme/dotfiles", path: "~/.dotfiles" },
          { repo: "acme/frontend", dir: "web-app" },
          { repo: "acme/archived-repo", skip: true },
        ],
      }),
    );
    expect(parsed.roots.mini).toBe("~/Dev");
    expect(parsed.repos).toHaveLength(4);
    expect(parsed.repos[1]?.path).toBe("~/.dotfiles");
    expect(parsed.repos[2]?.dir).toBe("web-app");
    expect(parsed.repos[3]?.skip).toBe(true);

    // Also supports object-map `repos` format (`{ "owner/repo": { path?, dir?, skip? } }`)
    const parsedMap = parseReposJsonText(
      JSON.stringify({
        roots: { mini: "~/Dev" },
        repos: {
          "Acme/Core-Api": {},
          "Acme/Dotfiles": { path: "~/.dotfiles" },
        },
      }),
    );
    expect(parsedMap.repos).toHaveLength(2);
    expect(parsedMap.repos[0]?.repository).toBe("acme/core-api");
    expect(parsedMap.repos[1]?.path).toBe("~/.dotfiles");

    const destDefault = resolveCloneDestination({
      repository: "acme/core-api",
      config: {
        maxMirrorBytes: 50_000_000,
        defaultCloneRoot: "~/Dev",
        syncIntervalSeconds: 60,
        repoOverrides: [],
      },
    });
    expect(destDefault).toBe(NodePath.join(NodeOS.homedir(), "Dev", "core-api"));

    const destCustomPath = resolveCloneDestination({
      repository: "acme/dotfiles",
      catalogPath: "~/.dotfiles",
      config: {
        maxMirrorBytes: 50_000_000,
        defaultCloneRoot: "~/Dev",
        syncIntervalSeconds: 60,
        repoOverrides: [],
      },
    });
    expect(destCustomPath).toBe(NodePath.join(NodeOS.homedir(), ".dotfiles"));
  });

  it("summarizes tool turn items cleanly", () => {
    const cmdSummary = summarizeToolTurnItem(
      "command_execution",
      JSON.stringify({
        title: "Run tests",
        input: { command: "pnpm test src/fleet.test.ts" },
      }),
    );
    expect(cmdSummary).toContain("command_execution");
    expect(cmdSummary).toContain("pnpm test src/fleet.test.ts");

    const fileSummary = summarizeToolTurnItem(
      "file_change",
      JSON.stringify({
        files: [{ path: "apps/server/src/velo/fleet/FleetService.ts" }],
      }),
    );
    expect(fileSummary).toContain("FleetService.ts");
  });

  it("clones a local git repository cleanly into the resolved root", () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-fleet-clone-"));
    try {
      const originBare = NodePath.join(tmpRoot, "origin.git");
      const seedDir = NodePath.join(tmpRoot, "seed");
      const targetDir = NodePath.join(tmpRoot, "clones", "demo-repo");

      NodeChildProcess.execFileSync("git", ["init", "--bare", originBare], { stdio: "ignore" });
      NodeChildProcess.execFileSync("git", ["init", seedDir], { stdio: "ignore" });
      NodeFS.writeFileSync(NodePath.join(seedDir, "README.md"), "# Demo\n", "utf8");
      NodeChildProcess.execFileSync("git", [
        "-C",
        seedDir,
        "config",
        "user.email",
        "test@example.com",
      ]);
      NodeChildProcess.execFileSync("git", ["-C", seedDir, "config", "user.name", "Test"]);
      NodeChildProcess.execFileSync("git", ["-C", seedDir, "add", "README.md"]);
      NodeChildProcess.execFileSync("git", ["-C", seedDir, "commit", "-m", "init"], {
        stdio: "ignore",
      });
      NodeChildProcess.execFileSync("git", ["-C", seedDir, "remote", "add", "origin", originBare]);
      NodeChildProcess.execFileSync("git", ["-C", seedDir, "push", "origin", "HEAD:main"], {
        stdio: "ignore",
      });

      NodeFS.mkdirSync(NodePath.dirname(targetDir), { recursive: true });
      NodeChildProcess.execFileSync("git", ["clone", originBare, targetDir], { stdio: "ignore" });
      expect(NodeFS.existsSync(NodePath.join(targetDir, ".git"))).toBe(true);
      expect(NodeFS.readFileSync(NodePath.join(targetDir, "README.md"), "utf8")).toBe("# Demo\n");
    } finally {
      NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("paging_v2 migration clears stale fork repos/presence, keeps local cursor, resets remote cursor, and reconciles threads", () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-fleet-mig-"));
    const dbPath = NodePath.join(tmpRoot, "fleet-index.sqlite");
    try {
      // Seed a legacy pre-paging_v2 database with fork keyed to upstream and a manual override.
      const seed = new NodeSqlite.DatabaseSync(dbPath);
      seed.exec(`
        CREATE TABLE fleet_config (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
        CREATE TABLE fleet_peers (
          environment_id TEXT PRIMARY KEY, label TEXT NOT NULL, reachable INTEGER NOT NULL DEFAULT 1,
          is_local INTEGER NOT NULL DEFAULT 0, last_synced_at TEXT, last_error TEXT, cursor_updated_at TEXT
        );
        CREATE TABLE fleet_threads (
          environment_id TEXT NOT NULL, thread_id TEXT NOT NULL, project_id TEXT NOT NULL,
          project_title TEXT NOT NULL, repository TEXT, title TEXT NOT NULL, branch TEXT,
          archived INTEGER NOT NULL DEFAULT 0, settled INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (environment_id, thread_id)
        );
        CREATE TABLE fleet_items (
          environment_id TEXT NOT NULL, item_id TEXT NOT NULL, thread_id TEXT NOT NULL,
          source TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          PRIMARY KEY (environment_id, item_id)
        );
        CREATE VIRTUAL TABLE fleet_items_fts USING fts5(
          title, text, project_title, repository, machine_label,
          environment_id UNINDEXED, thread_id UNINDEXED, item_id UNINDEXED, source UNINDEXED
        );
        CREATE TABLE fleet_fts_map (
          environment_id TEXT NOT NULL, item_id TEXT NOT NULL, fts_rowid INTEGER NOT NULL,
          PRIMARY KEY (environment_id, item_id)
        );
        CREATE TABLE fleet_repos (
          repository TEXT PRIMARY KEY, remote_url TEXT, title TEXT NOT NULL, default_branch TEXT,
          dir TEXT, path TEXT, skip INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
        );
        CREATE TABLE fleet_repo_presence (
          repository TEXT NOT NULL, environment_id TEXT NOT NULL, project_id TEXT NOT NULL,
          workspace_root TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (repository, environment_id)
        );
        INSERT INTO fleet_peers VALUES
          ('local', 'This Mac', 1, 1, '2026-12-07T00:00:00.000Z', NULL, '2026-12-07T00:00:00.000Z'),
          ('peer', 'Other Mac', 1, 0, '2026-12-07T00:00:00.000Z', NULL, '2026-12-07T00:00:00.000Z');
        INSERT INTO fleet_repos VALUES
          ('pingdotgg/t3code', 'https://github.com/pingdotgg/t3code.git', 'Velo', 'main', NULL, NULL, 0, '2026-12-07T00:00:00.000Z'),
          ('acme/manual', 'https://github.com/acme/manual.git', 'Manual', 'main', 'custom-dir', NULL, 0, '2026-12-07T00:00:00.000Z'),
          ('example/name-only-saved', NULL, 'Name Only', NULL, NULL, NULL, 0, '2026-12-07T00:00:00.000Z');
        INSERT INTO fleet_repo_presence VALUES
          ('pingdotgg/t3code', 'local', 'proj-mtalk', '/Users/dev/Velo', '2026-12-07T00:00:00.000Z');
        INSERT INTO fleet_threads VALUES
          ('local', 'thread-1', 'proj-mtalk', 'Velo', 'pingdotgg/t3code', 'Fork work', 'main', 0, 0, '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z');
        INSERT INTO fleet_items VALUES
          ('local', 'item-1', 'thread-1', 'assistant', 'unique fork reconcile payload', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z');
        INSERT INTO fleet_items_fts (rowid, title, text, project_title, repository, machine_label, environment_id, thread_id, item_id, source) VALUES
          (1, 'Fork work', 'Fork work main', 'Velo', 'pingdotgg/t3code', 'This Mac', 'local', 'thread-1', 'title:thread-1', 'title'),
          (2, 'Fork work', 'unique fork reconcile payload', 'Velo', 'pingdotgg/t3code', 'This Mac', 'local', 'thread-1', 'item-1', 'assistant');
        INSERT INTO fleet_fts_map VALUES
          ('local', 'title:thread-1', 1),
          ('local', 'item-1', 2);
      `);
      seed.close();

      const db = new FleetIndexDb(dbPath);
      try {
        // Local cursor stays intact (no 17s full replay); remote peer cursor resets for lossless re-pull.
        expect(db.getPeerCursor(localEnv)).toBe("2026-12-07T00:00:00.000Z");
        expect(db.getPeerCursor(peerEnv)).toBeNull();
        // Auto-discovered upstream fork key is cleared; manual override and name-only save are preserved.
        const reposAfterMig = db.listRepos();
        expect(reposAfterMig.map((r) => r.repository)).toEqual([
          "acme/manual",
          "example/name-only-saved",
        ]);
        expect(reposAfterMig[0]?.dir).toBe("custom-dir");

        // Next local scan repopulates origin-first repo & reconciles existing local thread repository.
        db.ingestFeed({
          environmentId: localEnv,
          label: "This Mac",
          isLocal: true,
          syncedAt: "2026-12-07T01:00:00.000Z",
          nextCursor: "2026-12-07T00:00:00.000Z",
          threads: [],
          items: [],
          repos: [
            {
              repository: "markwai/mtalk",
              remoteUrl: "https://github.com/markwai/mtalk.git",
              title: "Velo",
              defaultBranch: "main",
              dir: null,
              path: null,
              skip: false,
              projectId: ProjectId.make("proj-mtalk"),
              workspaceRoot: "/Users/dev/Velo",
            },
          ],
        });
        const repos = db.listRepos();
        expect(repos.map((r) => r.repository)).toEqual([
          "acme/manual",
          "example/name-only-saved",
          "markwai/mtalk",
        ]);
        expect(repos.find((r) => r.repository === "markwai/mtalk")?.presentOn).toHaveLength(1);
        const exported = db.exportLocalFeed({
          localEnvironmentId: localEnv,
          localLabel: "This Mac",
          since: null,
          limit: 50,
          generatedAt: "2026-12-07T01:00:00.000Z",
        });
        expect(exported.threads[0]?.repository).toBe("markwai/mtalk");
        const ftsHits = db.search({ query: "markwai reconcile" }, localEnv);
        expect(ftsHits).toHaveLength(1);
        expect(ftsHits[0]?.repository).toBe("markwai/mtalk");
        const titleHits = db.search({ query: "markwai main" }, localEnv);
        expect(titleHits).toHaveLength(1);
        expect(titleHits[0]?.source).toBe("title");
        expect(titleHits[0]?.repository).toBe("markwai/mtalk");
      } finally {
        db.close();
      }
    } finally {
      NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("updates item FTS rows when a thread arrives after its items without rewriting unchanged rows", () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-fleet-fts-"));
    const dbPath = NodePath.join(tmpRoot, "fleet-index.sqlite");
    const db = new FleetIndexDb(dbPath);
    try {
      const tId = ThreadId.make("thread:late");
      const pId = ProjectId.make("project:late");
      // Item arrives before its thread.
      db.ingestFeed({
        environmentId: peerEnv,
        label: "Peer",
        isLocal: false,
        syncedAt: timestamp(1),
        nextCursor: timestamp(1),
        threads: [],
        items: [
          {
            itemId: "item:early",
            threadId: tId,
            source: "assistant",
            text: "unique early payload token",
            createdAt: timestamp(1),
            updatedAt: timestamp(1),
          },
        ],
        repos: [],
      });
      // Thread arrives later with its title; item FTS row should pick up the title.
      const lateThread: FleetFeedThread = {
        threadId: tId,
        projectId: pId,
        projectTitle: "LateProj",
        repository: "acme/late",
        title: "QuantumWidget Title",
        branch: "main",
        archived: false,
        settled: false,
        createdAt: timestamp(2),
        updatedAt: timestamp(2),
      };
      db.ingestFeed({
        environmentId: peerEnv,
        label: "Peer",
        isLocal: false,
        syncedAt: timestamp(2),
        nextCursor: timestamp(2),
        threads: [lateThread],
        items: [],
        repos: [],
      });
      const hits = db.search({ query: "QuantumWidget early" }, localEnv);
      expect(hits).toHaveLength(1);
      expect(hits[0]?.title).toBe("QuantumWidget Title");

      // Re-ingesting the unchanged thread should not rewrite item FTS storage rows.
      const check = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        const before = (
          check.prepare("SELECT COUNT(*) AS n FROM fleet_items_fts_data").get() as { n: number }
        ).n;
        for (let i = 0; i < 5; i++) {
          db.ingestFeed({
            environmentId: peerEnv,
            label: "Peer",
            isLocal: false,
            syncedAt: timestamp(10 + i),
            nextCursor: timestamp(10 + i),
            threads: [{ ...lateThread, updatedAt: timestamp(10 + i) }],
            items: [],
            repos: [],
          });
        }
        const after = (
          check.prepare("SELECT COUNT(*) AS n FROM fleet_items_fts_data").get() as { n: number }
        ).n;
        // Only the title row updates; the item row is untouched, so FTS segments stay minimal.
        expect(after - before).toBeLessThanOrEqual(5);
      } finally {
        check.close();
      }
    } finally {
      db.close();
      NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

const hostEnv = EnvironmentId.make("host");
const searchMatch = (
  environmentId: EnvironmentId,
  id: number,
  source: "user" | "tool" = "user",
) => ({
  environmentId,
  machineLabel: environmentId,
  threadId: thread(id).threadId,
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  repository: null,
  title: `Thread ${id}`,
  branch: null,
  source,
  snippet: `deploy ${id}`,
  archived: false,
  settled: false,
  reachable: true,
  lastSyncedAt: timestamp(4000),
  updatedAt: timestamp(id),
  messageCreatedAt: null,
});
/** This Mac sees `host` as the search host, published at https://host.example. */
const viewFromNonHost = () => {
  answeringAs.set("host.example", hostEnv);
  fleetView = {
    ...fleetView,
    searchHost: hostChoice(hostEnv),
    environments: [
      publishedPeer(localEnv, "https://local.example"),
      publishedPeer(hostEnv, "https://host.example"),
      publishedPeer(peerEnv),
    ],
  };
};

describe("search host credentials and routing", () => {
  it.effect("asks who answers before sending any credential, and sends none to an impostor", () =>
    withServices(
      Effect.gen(function* () {
        const sent: string[] = [];
        const service = yield* makeFleet({
          dbPath: ":memory:",
          startBackgroundLoop: false,
          fetchFn: async (url, init) => {
            sent.push(`${String(url)} ${new Headers(init?.headers).get("authorization")}`);
            return peerPage();
          },
        });
        answeringAs.set("peer.example", EnvironmentId.make("someone-else"));
        expect(yield* service.syncNow()).toMatchObject({ syncedPeers: 0, failedPeers: 1 });
        expect(probes).toEqual(["https://peer.example"]);
        expect(mintedFeedCredentials).toEqual([]);
        expect(sent).toEqual([]);
        expect(
          (yield* service.status()).peers.find((entry) => entry.environmentId === peerEnv),
        ).toMatchObject({
          reachable: false,
          lastError: "https://peer.example now answers as another Mac",
        });

        answeringAs.set("peer.example", peerEnv);
        expect(yield* service.syncNow()).toMatchObject({ syncedPeers: 1 });
        expect(mintedFeedCredentials).toHaveLength(1);
        expect(sent).toHaveLength(1);
      }),
    ),
  );

  it.effect("never follows a redirect with a credential", () =>
    withServices(
      Effect.gen(function* () {
        const requests: Array<{ url: string; redirect: RequestInit["redirect"] }> = [];
        const service = yield* makeFleet({
          dbPath: ":memory:",
          startBackgroundLoop: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), redirect: init?.redirect });
            return new Response(null, {
              status: 307,
              headers: { location: "https://evil.example/api/velo/fleet/feed" },
            });
          },
        });
        expect(yield* service.syncNow()).toMatchObject({ syncedPeers: 0, failedPeers: 1 });
        expect(requests.map((request) => new URL(request.url).host)).toEqual(["peer.example"]);
        expect(requests.every((request) => request.redirect === "manual")).toBe(true);
        expect(
          (yield* service.status()).peers.find((entry) => entry.environmentId === peerEnv)
            ?.lastError,
        ).toBe("https://peer.example redirected a fleet request; it was not followed");
      }),
    ),
  );

  it.effect("skips plain-http LAN addresses but uses https and this machine's loopback", () =>
    withServices(
      Effect.gen(function* () {
        const hosts: string[] = [];
        const service = yield* makeFleet({
          dbPath: ":memory:",
          startBackgroundLoop: false,
          fetchFn: async (url) => {
            hosts.push(new URL(String(url)).host);
            return peerPage();
          },
        });
        const lanOnly = {
          ...publishedPeer(peerEnv),
          endpoints: [{ kind: "lan" as const, url: "http://192.168.1.50:4773" }],
        };
        fleetView = { ...fleetView, environments: [lanOnly] };
        expect(yield* service.syncNow()).toMatchObject({ syncedPeers: 0, failedPeers: 1 });
        expect(probes).toEqual([]);
        expect(mintedFeedCredentials).toEqual([]);
        expect(
          (yield* service.status()).peers.find((entry) => entry.environmentId === peerEnv)
            ?.lastError,
        ).toBe(
          "This Mac publishes only plain-http LAN addresses; connect it over Tailscale or a tunnel",
        );

        answeringAs.set("127.0.0.1:4999", peerEnv);
        fleetView = {
          ...fleetView,
          environments: [
            {
              ...lanOnly,
              endpoints: [
                ...lanOnly.endpoints,
                { kind: "cloudflare" as const, url: "http://127.0.0.1:4999" },
              ],
            },
          ],
        };
        expect(yield* service.syncNow()).toMatchObject({ syncedPeers: 1 });
        expect(probes).toEqual(["http://127.0.0.1:4999"]);
        expect(hosts).toEqual(["127.0.0.1:4999"]);
      }),
    ),
  );

  it.effect("drops a departed host’s remote results before the next sync", () =>
    withServices(
      Effect.gen(function* () {
        const service = yield* makeFleet({
          dbPath: ":memory:",
          startBackgroundLoop: false,
          fetchFn: async () => peerPage(),
        });
        yield* service.syncNow();
        expect((yield* service.searchLocalIndex({ query: "Message" })).matches).toHaveLength(1);
        fleetView = {
          ...fleetView,
          departed: true,
          searchHostKnown: false,
          fleetKnown: false,
          searchHost: null,
          environments: [],
        };
        expect((yield* service.searchLocalIndex({ query: "Message" })).matches).toEqual([]);
        expect((yield* service.status()).peers.some((peer) => peer.environmentId === peerEnv)).toBe(
          false,
        );
      }),
    ),
  );

  it.effect(
    "shares one token for concurrent pokes, falls back on a thrown POST and keeps it on a non-host",
    () =>
      withServices(
        Effect.gen(function* () {
          viewFromNonHost();
          answeringAs.set("offline.example", peerEnv);
          const peer = {
            ...publishedPeer(peerEnv),
            endpoints: [
              { kind: "lan" as const, url: "http://192.168.0.1:4773" },
              { kind: "tailscale" as const, url: "https://offline.example" },
              ...publishedPeer(peerEnv).endpoints,
            ],
          };
          fleetView = {
            ...fleetView,
            environments: [peer, publishedPeer(hostEnv, "https://host.example")],
          };
          const posts: string[] = [];
          const service = yield* makeFleet({
            dbPath: ":memory:",
            startBackgroundLoop: false,
            fetchFn: async (url, init) => {
              expect(init?.method).toBe("POST");
              expect(init?.redirect).toBe("manual");
              expect(init?.body).toBe('{"sha":"sha1"}');
              const host = new URL(String(url)).hostname;
              posts.push(host);
              if (host === "offline.example") throw new Error("route failed");
              return new Response(null, { status: 204 });
            },
          });
          const poke = service.notifySettings({ peer, sha: "sha1" });
          yield* Effect.all([poke, poke], { concurrency: 2 });
          expect(posts.filter((host) => host === "peer.example")).toHaveLength(2);
          expect(posts).toContain("offline.example");
          expect(mintedFeedCredentials).toHaveLength(1);
          yield* service.syncNow();
          yield* poke;
          expect(posts.at(-1)).toBe("peer.example");
          expect(mintedFeedCredentials).toHaveLength(1);
          fleetView = { ...fleetView, generation: 2 };
          yield* poke;
          expect(mintedFeedCredentials).toHaveLength(2);
        }),
      ),
  );

  it.effect("keeps the mirror until search-host.json has been read for this config repo", () =>
    withServices(
      Effect.gen(function* () {
        const service = yield* makeFleet({
          dbPath: ":memory:",
          startBackgroundLoop: false,
          fetchFn: async () => peerPage(),
        });
        yield* service.syncNow();
        expect((yield* service.searchLocalIndex({ query: "Message" })).matches).toHaveLength(1);

        // Upgraded from before search hosts: synced before, but the host is not known yet.
        fleetView = { ...fleetView, searchHost: null, searchHostKnown: false };
        yield* service.syncNow();
        expect((yield* service.searchLocalIndex({ query: "Message" })).matches).toHaveLength(1);

        fleetView = { ...fleetView, searchHostKnown: true };
        yield* service.syncNow();
        expect((yield* service.searchLocalIndex({ query: "Message" })).matches).toHaveLength(0);
      }),
    ),
  );

  it.effect(
    "an older Mac that refuses the feed purpose is pulled over its peer link, or says to update",
    () =>
      withServices(
        Effect.gen(function* () {
          const authorizations: Array<string | null> = [];
          const fetchFn: typeof fetch = async (_url, init) => {
            authorizations.push(new Headers(init?.headers).get("authorization"));
            return peerPage();
          };
          mintFailure = new FleetProfileService.FeedPurposeUnsupported({
            message: FleetProfileService.FEED_PURPOSE_UNSUPPORTED_MESSAGE,
          });

          const unlinked = yield* makeFleet({
            dbPath: ":memory:",
            startBackgroundLoop: false,
            fetchFn,
          });
          expect(yield* unlinked.syncNow()).toMatchObject({ syncedPeers: 0, failedPeers: 1 });
          expect(
            (yield* unlinked.status()).peers.find((entry) => entry.environmentId === peerEnv)
              ?.lastError,
          ).toBe("Update Velo on this Mac to enable read-only fleet feeds.");
          expect(authorizations).toEqual([]);

          const linked = yield* makeFleet({
            dbPath: ":memory:",
            startBackgroundLoop: false,
            fetchFn,
          }).pipe(
            Effect.provide(
              Layer.mock(PeerLinks.PeerLinks)({
                resolve: (environmentId) =>
                  Effect.succeed({
                    link: {} as PeerLink,
                    url: environmentId === peerEnv ? "https://peer.example" : "https://nowhere",
                    token: "link-token",
                    capabilities: { repositoryIdentity: true },
                  }),
              }),
            ),
          );
          expect(yield* linked.syncNow()).toMatchObject({ syncedPeers: 1, failedPeers: 0 });
          expect(authorizations).toEqual(["Bearer link-token"]);
          expect((yield* linked.searchLocalIndex({ query: "Message" })).matches).toHaveLength(1);
        }),
      ),
  );

  it.effect("stops after one new feed token when a Mac keeps refusing it", () =>
    withServices(
      Effect.gen(function* () {
        let refuse = false;
        let feedRequests = 0;
        const service = yield* makeFleet({
          dbPath: ":memory:",
          startBackgroundLoop: false,
          fetchFn: async () => {
            feedRequests++;
            return refuse ? new Response("{}", { status: 401 }) : peerPage();
          },
        });
        yield* service.syncNow();
        expect(mintedFeedCredentials).toHaveLength(1);
        refuse = true;
        feedRequests = 0;
        expect(yield* service.syncNow()).toMatchObject({ syncedPeers: 0, failedPeers: 1 });
        expect(mintedFeedCredentials).toHaveLength(2);
        expect(feedRequests).toBe(2);
        // With no token cached, a fresh one that is refused is not minted again.
        feedRequests = 0;
        yield* service.syncNow();
        expect(mintedFeedCredentials).toHaveLength(3);
        expect(feedRequests).toBe(1);
      }),
    ),
  );

  it.effect(
    "a Mac that is not the search host asks it, keeping its own rows, and falls back when it is away",
    () =>
      withServices(
        Effect.gen(function* () {
          const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-fleet-host-"));
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => NodeFS.rmSync(tmpRoot, { recursive: true, force: true })),
          );
          const dbPath = NodePath.join(tmpRoot, "fleet-index.sqlite");
          const seeded = new FleetIndexDb(dbPath);
          seed(seeded, localEnv, [thread(1)], [{ ...item(1), source: "tool", text: "deploy old" }]);
          seeded.close();

          viewFromNonHost();
          let hostAway = false;
          const asked: Array<{ url: string; authorization: string | null }> = [];
          const service = yield* makeFleet({
            dbPath,
            startBackgroundLoop: false,
            fetchFn: async (url, init) => {
              const parsed = new URL(String(url));
              asked.push({
                url: `${parsed.origin}${parsed.pathname}${parsed.search}`,
                authorization: new Headers(init?.headers).get("authorization"),
              });
              if (hostAway) throw new Error("connect ECONNREFUSED");
              if (parsed.pathname === "/api/velo/fleet/repos") {
                return Response.json({
                  defaultCloneRoot: "/host/Documents",
                  repos: [
                    {
                      repository: "github.com/example/shared",
                      remoteUrl: null,
                      title: "shared",
                      defaultBranch: null,
                      dir: null,
                      path: null,
                      skip: false,
                      presentOn: [
                        {
                          environmentId: localEnv,
                          machineLabel: "Local",
                          projectId: ProjectId.make("removed-local"),
                          workspaceRoot: "/code/removed",
                          reachable: true,
                        },
                        {
                          environmentId: peerEnv,
                          machineLabel: "Peer",
                          projectId: ProjectId.make("peer-project"),
                          workspaceRoot: "/peer/shared",
                          reachable: false,
                        },
                      ],
                    },
                  ],
                });
              }
              return Response.json({
                matches: [searchMatch(peerEnv, 2), searchMatch(localEnv, 3)],
                indexUpdatedAt: timestamp(5000),
              });
            },
          });

          const found = yield* service.search({ query: "deploy", limit: 10 });
          expect(found.searchHost).toEqual({
            environmentId: hostEnv,
            label: "host",
            reachable: true,
            error: null,
          });
          // This Mac's own tool-call hit stays; the host's copy of this Mac is not used.
          expect(found.matches.map((match) => [match.environmentId, match.source])).toEqual([
            [localEnv, "tool"],
            [peerEnv, "user"],
          ]);
          expect(asked).toEqual([
            {
              url: "https://host.example/api/velo/fleet/search?query=deploy&limit=10",
              authorization: "Bearer feed-token-1",
            },
          ]);
          expect(mintedFeedCredentials).toEqual([
            { targetBaseUrl: "https://host.example", expectedEnvironmentId: hostEnv },
          ]);

          const repos = yield* service.listRepos();
          expect(repos.searchHost?.reachable).toBe(true);
          expect(repos.repos.map((entry) => entry.repository)).toContain("example/shared");
          expect(
            repos.repos
              .find((entry) => entry.repository === "example/shared")
              ?.presentOn.map((presence) => presence.environmentId),
          ).toEqual([peerEnv]);

          // An online host may still have the removed peer's mirror.
          fleetView = {
            ...fleetView,
            environments: fleetView.environments.filter((peer) => peer.environmentId !== peerEnv),
          };
          const pruned = yield* service.search({ query: "deploy", limit: 10 });
          expect(pruned.matches.map((match) => match.environmentId)).toEqual([localEnv]);
          expect(
            (yield* service.listRepos()).repos.some((repo) => repo.repository === "example/shared"),
          ).toBe(false);

          // Asking for this Mac's own rows never leaves this Mac.
          asked.length = 0;
          yield* service.search({ query: "deploy", environmentId: localEnv });
          expect(asked).toEqual([]);

          hostAway = true;
          const away = yield* service.search({ query: "deploy" });
          expect(away.searchHost).toMatchObject({ environmentId: hostEnv, reachable: false });
          expect(away.matches.map((match) => match.environmentId)).toEqual([localEnv]);
          const tries = asked.length;
          yield* service.search({ query: "deploy" });
          expect(asked.length).toBe(tries);
          yield* TestClock.adjust("31 seconds");
          yield* service.search({ query: "deploy" });
          expect(asked.length).toBeGreaterThan(tries);
        }),
      ),
  );
});

describe("asking the search host", () => {
  it.effect(
    "passes on the host's reach and newer index time, skips blank queries, and forgets unpublished addresses",
    () =>
      withServices(
        Effect.gen(function* () {
          viewFromNonHost();
          const asked: string[] = [];
          const service = yield* makeFleet({
            dbPath: ":memory:",
            startBackgroundLoop: false,
            fetchFn: async (url) => {
              asked.push(new URL(String(url)).origin);
              return Response.json({
                matches: [],
                indexUpdatedAt: timestamp(9000),
                mirrorReachAt: timestamp(7),
              });
            },
          });
          // A blank query never reaches the host, so it cannot back the host off either.
          yield* service.search({ query: "   " });
          expect(asked).toEqual([]);
          expect(yield* service.search({ query: "deploy" })).toMatchObject({
            indexUpdatedAt: timestamp(9000),
            mirrorReachAt: timestamp(7),
            searchHost: { environmentId: hostEnv, reachable: true },
          });

          // The host moved; the address it no longer publishes is not probed again.
          answeringAs.set("host2.example", hostEnv);
          fleetView = {
            ...fleetView,
            environments: [
              publishedPeer(localEnv, "https://local.example"),
              publishedPeer(hostEnv, "https://host2.example"),
              publishedPeer(peerEnv),
            ],
          };
          probes.length = 0;
          yield* service.search({ query: "deploy" });
          expect(probes).toEqual(["https://host2.example"]);
        }),
      ),
  );
});

describe("dropping a Mac", () => {
  it("prunes auto-discovered repos no Mac has any more, and keeps catalog entries", () => {
    const db = new FleetIndexDb(":memory:");
    try {
      const repo = (repository: string, dir: string | null = null) => ({
        repository,
        remoteUrl: null,
        title: repository,
        defaultBranch: null,
        dir,
        path: null,
        skip: false,
        projectId: ProjectId.make(`project:${repository}`),
        workspaceRoot: `/peer/${repository}`,
      });
      db.ingestFeed({
        environmentId: peerEnv,
        label: "Peer",
        isLocal: false,
        syncedAt: timestamp(1),
        nextCursor: timestamp(1),
        threads: [],
        items: [],
        repos: [repo("example/only-peer"), repo("example/pinned", "pinned")],
      });
      db.ingestFeed({
        environmentId: localEnv,
        label: "Local",
        isLocal: true,
        syncedAt: timestamp(1),
        nextCursor: timestamp(1),
        threads: [],
        items: [],
        repos: [repo("example/shared")],
      });
      db.ingestFeed({
        environmentId: peerEnv,
        label: "Peer",
        isLocal: false,
        syncedAt: timestamp(2),
        nextCursor: timestamp(2),
        threads: [],
        items: [],
        repos: [repo("example/shared")],
      });
      db.dropPeer(peerEnv);
      expect(db.listRepos().map((entry) => entry.repository)).toEqual([
        "example/pinned",
        "example/shared",
      ]);
    } finally {
      db.close();
    }
  });

  it("never deletes a repo saved by hand, even one only the dropped Mac had cloned", () => {
    const db = new FleetIndexDb(":memory:");
    try {
      db.upsertCatalogRepo({ repository: "example/saved" }, timestamp(1));
      db.dropPeer(EnvironmentId.make("unrelated"));
      expect(db.listRepos().map((entry) => entry.repository)).toEqual(["example/saved"]);

      db.ingestFeed({
        environmentId: peerEnv,
        label: "Peer",
        isLocal: false,
        syncedAt: timestamp(2),
        nextCursor: timestamp(2),
        threads: [],
        items: [],
        repos: ["example/saved", "example/discovered"].map((repository) => ({
          repository,
          remoteUrl: null,
          title: repository,
          defaultBranch: null,
          dir: null,
          path: null,
          skip: false,
          projectId: ProjectId.make(`project:${repository}`),
          workspaceRoot: `/peer/${repository}`,
        })),
      });
      db.dropPeer(peerEnv);
      expect(db.listRepos().map((entry) => entry.repository)).toEqual(["example/saved"]);
    } finally {
      db.close();
    }
  });

  it("preserves ambiguous legacy catalog entries (including name-only saves) across upgrade", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-fleet-manual-"));
    const dbPath = NodePath.join(dir, "index.sqlite");
    try {
      new FleetIndexDb(dbPath).close();
      const raw = new NodeSqlite.DatabaseSync(dbPath);
      raw.exec(`
        ALTER TABLE fleet_repos DROP COLUMN manual;
        INSERT INTO fleet_repos (repository, title, dir, skip, updated_at) VALUES
          ('example/pinned', 'pinned', 'pinned', 0, '${timestamp(1)}'),
          ('example/name-only-saved', 'name-only-saved', NULL, 0, '${timestamp(1)}');
        INSERT INTO fleet_repo_presence VALUES
          ('example/pinned', 'peer', 'p1', '/peer/pinned', '${timestamp(1)}'),
          ('example/name-only-saved', 'peer', 'p2', '/peer/name-only', '${timestamp(1)}');
      `);
      raw.close();
      const db = new FleetIndexDb(dbPath);
      try {
        db.ingestFeed({
          environmentId: peerEnv,
          label: "Peer",
          isLocal: false,
          syncedAt: timestamp(2),
          nextCursor: timestamp(2),
          threads: [],
          items: [],
          repos: [
            {
              repository: "example/post-upgrade-discovered",
              remoteUrl: null,
              title: "discovered",
              defaultBranch: null,
              dir: null,
              path: null,
              skip: false,
              projectId: ProjectId.make("p3"),
              workspaceRoot: "/peer/discovered",
            },
          ],
        });
        db.dropPeer(peerEnv);
        expect(db.listRepos().map((entry) => entry.repository)).toEqual([
          "example/name-only-saved",
          "example/pinned",
        ]);
      } finally {
        db.close();
      }
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("mirror reach", () => {
  it("is the latest of each mirrored Mac's oldest row, never this Mac's own", () => {
    const db = new FleetIndexDb(":memory:");
    try {
      expect(db.getMirrorReachAt()).toBeNull();
      seed(db, localEnv, [thread(0)], [item(0, timestamp(1))]);
      expect(db.getMirrorReachAt()).toBeNull();
      // A small Mac with old rows must not hide a large Mac whose older rows were evicted.
      const small = EnvironmentId.make("small");
      seed(db, small, [thread(1)], [item(1, timestamp(10))], false);
      seed(db, peerEnv, [thread(2)], [item(2, timestamp(500)), item(3, timestamp(900))], false);
      expect(db.getMirrorReachAt()).toBe(timestamp(500));
      expect(db.getMirrorReachAt(small)).toBe(timestamp(10));
      expect(db.getMirrorReachAt(localEnv)).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("project parity catalog", () => {
  it("replaces each machine's full presence snapshot, retains second checkouts, and separates hosts", () => {
    const db = new FleetIndexDb(":memory:");
    const repo = (repository: string, projectId: string) => ({
      repository,
      projectId: ProjectId.make(projectId),
      workspaceRoot: `/code/${projectId}`,
      remoteUrl: null,
      title: projectId,
      defaultBranch: null,
      dir: null,
      path: null,
      skip: false,
    });
    const sync = (environmentId: EnvironmentId, repos: ReturnType<typeof repo>[]) =>
      db.ingestFeed({
        environmentId,
        label: environmentId,
        isLocal: environmentId === localEnv,
        syncedAt: timestamp(1),
        nextCursor: null,
        threads: [],
        items: [],
        repos,
      });
    try {
      db.upsertCatalogRepo({ repository: "acme/app", dir: "app-override" }, timestamp(0));
      sync(localEnv, [
        repo("github.com/acme/app", "checkout-a"),
        repo("acme/app", "checkout-b"),
        repo("gitlab.com/acme/app", "gitlab"),
      ]);
      sync(peerEnv, [repo("acme/app", "peer-checkout")]);
      const github = db.listRepos().find((entry) => entry.repository === "acme/app");
      expect(github?.dir).toBe("app-override");
      expect(github?.presentOn.map((presence) => presence.projectId).sort()).toEqual([
        "checkout-a",
        "checkout-b",
        "peer-checkout",
      ]);
      expect(
        db.listRepos().find((entry) => entry.repository === "gitlab.com/acme/app")?.presentOn,
      ).toHaveLength(1);
      const feed = db.exportLocalFeed({
        localEnvironmentId: localEnv,
        localLabel: "Local",
        since: null,
        generatedAt: timestamp(1),
        limit: 500,
      });
      expect(
        feed.repos
          .filter((entry) => entry.repository === "acme/app")
          .map((entry) => entry.projectId)
          .sort(),
      ).toEqual(["checkout-a", "checkout-b"]);
      sync(localEnv, [repo("acme/app", "checkout-b")]);
      expect(
        db
          .listRepos()
          .find((entry) => entry.repository === "acme/app")
          ?.presentOn.map((presence) => presence.projectId)
          .sort(),
      ).toEqual(["checkout-b", "peer-checkout"]);
      sync(localEnv, []);
      expect(
        db
          .listRepos()
          .find((entry) => entry.repository === "acme/app")
          ?.presentOn.map((presence) => presence.environmentId),
      ).toEqual([peerEnv]);
    } finally {
      db.close();
    }
  });

  it("migrates an existing index in place without losing saved GitHub overrides or presence", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fleet-parity-"));
    const dbPath = NodePath.join(root, "fleet-index.sqlite");
    try {
      new FleetIndexDb(dbPath).close();
      const legacy = new NodeSqlite.DatabaseSync(dbPath);
      legacy.exec(`
        DELETE FROM fleet_config WHERE key = 'project_parity_v1';
        DROP TABLE fleet_repo_presence;
        CREATE TABLE fleet_repo_presence (
          repository TEXT NOT NULL, environment_id TEXT NOT NULL, project_id TEXT NOT NULL,
          workspace_root TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(repository, environment_id)
        );
        INSERT INTO fleet_repos VALUES ('github.com/bad repo', NULL, 'Invalid', NULL, NULL, NULL, 0, '${timestamp(1)}', 1);
        INSERT INTO fleet_repos VALUES ('github.com/acme/app', 'https://github.com/acme/app.git', 'App', NULL, 'chosen', NULL, 0, '${timestamp(1)}', 1);
        INSERT INTO fleet_repo_presence VALUES ('github.com/acme/app', 'local', 'checkout-a', '/code/a', '${timestamp(1)}');
      `);
      legacy.close();
      const db = new FleetIndexDb(dbPath);
      try {
        expect(db.listRepos().map((repo) => repo.repository)).toEqual([
          "acme/app",
          "github.com/bad repo",
        ]);
        db.recordRepoPresence({
          repository: "acme/app",
          environmentId: localEnv,
          projectId: ProjectId.make("checkout-b"),
          workspaceRoot: "/code/b",
          title: "App",
          nowIso: timestamp(2),
        });
        expect(db.listRepos().filter((repo) => repo.repository === "acme/app")).toMatchObject([
          {
            repository: "acme/app",
            dir: "chosen",
            presentOn: [{ projectId: "checkout-a" }, { projectId: "checkout-b" }],
          },
        ]);
      } finally {
        db.close();
      }
      const reopened = new FleetIndexDb(dbPath);
      try {
        expect(
          reopened.listRepos().find((repo) => repo.repository === "acme/app")?.presentOn,
        ).toHaveLength(2);
      } finally {
        reopened.close();
      }
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it.effect("ensureRepo prefers a later working checkout over a failed clone", () =>
    withServices(
      Effect.gen(function* () {
        const failed = yield* registerProject("a-failed");
        const working = yield* registerProject("z-working");
        const fleet = yield* makeFleet({ dbPath: ":memory:", startBackgroundLoop: false }).pipe(
          Effect.provide(
            Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
              get: (id) => Effect.succeed(id === failed ? failedClone(id) : null),
              retry: () => Effect.die("A working checkout must win"),
            }),
          ),
          Effect.provideService(RepositoryIdentityResolver.RepositoryIdentityResolver, {
            resolve: (root) =>
              Effect.succeed(
                root === "/code/z-working"
                  ? {
                      canonicalKey: "github.com/acme/app",
                      rootPath: root,
                      locator: {
                        source: "git-remote",
                        remoteName: "origin",
                        remoteUrl: "https://github.com/acme/app.git",
                      },
                    }
                  : null,
              ),
          }),
        );
        expect(yield* fleet.ensureRepo({ repository: "acme/app" })).toMatchObject({
          status: "already_present",
          projectId: working,
        });
      }),
    ),
  );

  it.effect.each(["acme/app", "other/repo"])(
    "ensureRepo neither retries nor reports present over a %s checkout in a failed clone's folder",
    (folderRepository) =>
      withServices(
        Effect.gen(function* () {
          const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fleet-occupied-"));
          NodeFS.mkdirSync(NodePath.join(root, ".git"));
          try {
            yield* registerProject("app", root);
            const fleet = yield* makeFleet({ dbPath: ":memory:", startBackgroundLoop: false }).pipe(
              Effect.provide(
                Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
                  get: (id) => Effect.succeed({ ...failedClone(id), destinationPath: root }),
                  retry: () => Effect.die("Retrying would discard the folder"),
                }),
              ),
              Effect.provideService(RepositoryIdentityResolver.RepositoryIdentityResolver, {
                resolve: (rootPath) =>
                  Effect.succeed({
                    canonicalKey: `github.com/${folderRepository}`,
                    rootPath,
                    locator: {
                      source: "git-remote",
                      remoteName: "origin",
                      remoteUrl: `https://github.com/${folderRepository}.git`,
                    },
                  }),
              }),
            );
            const failure = yield* fleet.ensureRepo({ repository: "acme/app" }).pipe(Effect.flip);
            expect(failure.message).toContain("now holds a Git repository");
            expect(failure.message).toContain("fatal: authentication failed");
            expect(NodeFS.existsSync(NodePath.join(root, ".git"))).toBe(true);
          } finally {
            NodeFS.rmSync(root, { recursive: true, force: true });
          }
        }),
      ),
  );

  it.effect("ensureRepo never retries over a repository at a moved project's clone folder", () =>
    withServices(
      Effect.gen(function* () {
        const moved = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fleet-moved-"));
        const original = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fleet-original-"));
        NodeFS.mkdirSync(NodePath.join(original, ".git"));
        NodeFS.mkdirSync(NodePath.join(moved, ".git"));
        try {
          yield* registerProject("app", moved);
          const fleet = yield* makeFleet({ dbPath: ":memory:", startBackgroundLoop: false }).pipe(
            Effect.provide(
              Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
                get: (id) => Effect.succeed({ ...failedClone(id), destinationPath: original }),
                retry: () => Effect.die("Retrying would discard the original folder"),
              }),
            ),
          );
          const failure = yield* fleet.ensureRepo({ repository: "acme/app" }).pipe(Effect.flip);
          expect(failure.message).toContain(`${original} now holds a Git repository`);
          expect(failure.message).toContain("deletes the folder");
          expect(NodeFS.existsSync(NodePath.join(original, ".git"))).toBe(true);
        } finally {
          NodeFS.rmSync(moved, { recursive: true, force: true });
          NodeFS.rmSync(original, { recursive: true, force: true });
        }
      }),
    ),
  );

  it.effect("ensureRepo rechecks the folder when a running clone has failed by retry time", () =>
    withServices(
      Effect.gen(function* () {
        const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fleet-race-"));
        NodeFS.mkdirSync(NodePath.join(root, ".git"));
        try {
          yield* registerProject("app", root);
          let reads = 0;
          const fleet = yield* makeFleet({ dbPath: ":memory:", startBackgroundLoop: false }).pipe(
            Effect.provide(
              Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
                get: (id) =>
                  Effect.sync(() => ({
                    ...failedClone(id),
                    destinationPath: root,
                    phase: reads++ === 0 ? ("running" as const) : ("failed" as const),
                  })),
                retry: () => Effect.die("Retrying would discard the failed checkout"),
              }),
            ),
          );
          const failure = yield* fleet
            .ensureRepo({ repository: "acme/app", wait: false })
            .pipe(Effect.flip);
          expect(failure.message).toContain(`${root} now holds a Git repository`);
          expect(NodeFS.existsSync(NodePath.join(root, ".git"))).toBe(true);
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
    ),
  );

  it.effect("ensureRepo does not retry a moved project's clone into its old folder", () =>
    withServices(
      Effect.gen(function* () {
        yield* registerProject("app", "/code/moved");
        const fleet = yield* makeFleet({ dbPath: ":memory:", startBackgroundLoop: false }).pipe(
          Effect.provide(
            Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
              get: (id) =>
                Effect.succeed({ ...failedClone(id), destinationPath: "/code/original" }),
              retry: () => Effect.die("Retrying would clone into the old folder"),
            }),
          ),
        );
        const failure = yield* fleet.ensureRepo({ repository: "acme/app" }).pipe(Effect.flip);
        expect(failure.message).toContain("can't be used or retried");
      }),
    ),
  );

  it.effect("ensureRepo does not warn about deleting a moved project's new checkout", () =>
    withServices(
      Effect.gen(function* () {
        const moved = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fleet-moved-good-"));
        NodeFS.mkdirSync(NodePath.join(moved, ".git"));
        try {
          yield* registerProject("app", moved);
          const fleet = yield* makeFleet({ dbPath: ":memory:", startBackgroundLoop: false }).pipe(
            Effect.provide(
              Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
                get: (id) =>
                  Effect.succeed({ ...failedClone(id), destinationPath: "/code/original" }),
                retry: () => Effect.die("Retrying would clone into the old folder"),
              }),
            ),
          );
          const failure = yield* fleet.ensureRepo({ repository: "acme/app" }).pipe(Effect.flip);
          expect(failure.message).toContain("can't be used or retried");
          expect(failure.message).not.toContain(`${moved} now holds`);
        } finally {
          NodeFS.rmSync(moved, { recursive: true, force: true });
        }
      }),
    ),
  );

  it.effect("ensureRepo counts a finished clone as present while its identity loads", () =>
    withServices(
      Effect.gen(function* () {
        const projectId = yield* registerProject("app");
        const fleet = yield* makeFleet({ dbPath: ":memory:", startBackgroundLoop: false }).pipe(
          Effect.provide(
            Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
              get: (id) => Effect.succeed({ ...failedClone(id), phase: "done", error: null }),
            }),
          ),
        );
        expect(yield* fleet.ensureRepo({ repository: "acme/app" })).toMatchObject({
          status: "already_present",
          projectId,
        });
      }),
    ),
  );

  it.effect("ensureRepo lets a finished clone's resolved identity decide", () =>
    withServices(
      Effect.gen(function* () {
        yield* registerProject("app");
        const fleet = yield* makeFleet({ dbPath: ":memory:", startBackgroundLoop: false }).pipe(
          Effect.provide(
            Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
              get: (id) => Effect.succeed({ ...failedClone(id), phase: "done", error: null }),
              start: () => Effect.die("started a fresh clone"),
            }),
          ),
          Effect.provideService(RepositoryIdentityResolver.RepositoryIdentityResolver, {
            resolve: (rootPath) =>
              Effect.succeed({
                canonicalKey: "github.com/other/repo",
                rootPath,
                locator: {
                  source: "git-remote",
                  remoteName: "origin",
                  remoteUrl: "https://github.com/other/repo.git",
                },
              }),
          }),
        );
        const exit = yield* fleet.ensureRepo({ repository: "acme/app" }).pipe(Effect.exit);
        expect(exit._tag).toBe("Failure");
      }),
    ),
  );

  it.effect.each(["running", "done"] as const)(
    "ensureRepo does not claim a moved project from its %s clone",
    (phase) =>
      withServices(
        Effect.gen(function* () {
          yield* registerProject("app", "/code/moved");
          const fleet = yield* makeFleet({ dbPath: ":memory:", startBackgroundLoop: false }).pipe(
            Effect.provide(
              Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
                get: (id) =>
                  Effect.succeed({
                    ...failedClone(id),
                    phase,
                    error: null,
                    destinationPath: "/code/original",
                  }),
                start: () => Effect.die("started a fresh clone"),
              }),
            ),
          );
          const exit = yield* fleet
            .ensureRepo({ repository: "acme/app", wait: false })
            .pipe(Effect.exit);
          expect(exit._tag).toBe("Failure");
          if (phase === "running") {
            const failure = yield* fleet
              .ensureRepo({ repository: "acme/app", wait: false })
              .pipe(Effect.flip);
            expect(failure.message).toContain("Removing that project deletes /code/original");
            expect(failure.message).not.toContain("add the repository again");
          }
        }),
      ),
  );

  it.effect("ensureRepo fails when a retried clone disappears before it reports", () =>
    withServices(
      Effect.gen(function* () {
        yield* registerProject("app");
        let retried = false;
        const fleet = yield* makeFleet({ dbPath: ":memory:", startBackgroundLoop: false }).pipe(
          Effect.provide(
            Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
              get: (id) => Effect.succeed(retried ? null : failedClone(id)),
              retry: () =>
                Effect.sync(() => {
                  retried = true;
                  return false;
                }),
            }),
          ),
        );
        const failure = yield* fleet
          .ensureRepo({ repository: "acme/app", wait: false })
          .pipe(Effect.flip);
        expect(failure.message).toBe("The repository clone was removed before it finished.");
      }),
    ),
  );

  it.effect.each(["running", "failed", "cancelled"] as const)(
    "ensureRepo attaches to %s clones, retries when needed and records completed presence",
    (phase) =>
      withServices(
        Effect.gen(function* () {
          const projectId = yield* registerProject("app");
          let snapshot: ProjectCloneSnapshot = { ...failedClone(projectId), phase };
          let retries = 0;
          let fail = false;
          const fleet = yield* makeFleet({ dbPath: ":memory:", startBackgroundLoop: false }).pipe(
            Effect.provide(
              Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
                get: () => Effect.succeed(snapshot),
                retry: () =>
                  Effect.sync(() => {
                    retries++;
                    snapshot = { ...snapshot, phase: "running", error: null };
                    return true;
                  }),
                stream: Stream.fromEffect(
                  Effect.sync(() => {
                    snapshot = {
                      ...snapshot,
                      phase: fail ? "failed" : "done",
                      error: fail ? "fatal: authentication failed" : null,
                    };
                    return [snapshot];
                  }),
                ),
              }),
            ),
          );
          yield* fleet.listRepos();
          expect(yield* fleet.ensureRepo({ repository: "acme/app", wait: false })).toMatchObject({
            status: "cloning",
            projectId,
          });
          expect(retries).toBe(phase === "running" ? 0 : 1);
          expect(yield* fleet.ensureRepo({ repository: "acme/app" })).toMatchObject({
            status: "already_present",
            projectId,
          });
          expect((yield* fleet.listRepos()).repos[0]?.presentOn).toMatchObject([{ projectId }]);
          snapshot = failedClone(projectId);
          fail = true;
          const failure = yield* fleet.ensureRepo({ repository: "acme/app" }).pipe(Effect.flip);
          expect(failure.message).toContain("fatal: authentication failed");
          expect(retries).toBe(phase === "running" ? 1 : 2);
        }),
      ),
  );

  it.effect("ensureRepo reports the detail when a tracked clone cannot start", () =>
    withServices(
      Effect.gen(function* () {
        const fleet = yield* makeFleet({ dbPath: ":memory:", startBackgroundLoop: false }).pipe(
          Effect.provide(
            Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
              get: () => Effect.succeed(null),
              start: () =>
                Effect.fail(
                  new SourceControlRepositoryError({
                    provider: SourceControlProviderKind.make("git"),
                    operation: "clone",
                    detail: "fatal: destination is not empty",
                  }),
                ),
            }),
          ),
        );
        const error = yield* fleet.ensureRepo({ repository: "acme/app" }).pipe(Effect.flip);
        expect(error.message).toContain("fatal: destination is not empty");
        const dotGit = yield* fleet
          .ensureRepo({ repository: "evil.example/o/.git.git" })
          .pipe(Effect.flip);
        expect(dotGit.message).toContain("folder named .git");
        const upperDotGit = yield* fleet
          .ensureRepo({ repository: "acme/app", destinationPath: "/code/.GIT" })
          .pipe(Effect.flip);
        expect(upperDotGit.message).toContain("folder named .git");
      }),
    ),
  );

  it.effect("overlapping syncs finish pulling and ingesting before the next pull starts", () =>
    withServices(
      Effect.gen(function* () {
        const requested = Promise.withResolvers<void>();
        const response = Promise.withResolvers<void>();
        const secondStarted = yield* Deferred.make<void>();
        const events: string[] = [];
        let pulls = 0;
        const fleet = yield* makeFleet({
          dbPath: ":memory:",
          startBackgroundLoop: false,
          fetchFn: answering(async () => {
            const pull = ++pulls;
            events.push(`start:${pull}`);
            if (pull === 1) {
              requested.resolve();
              await response.promise;
            }
            events.push(`end:${pull}`);
            return peerPage([], []);
          }),
        });
        const first = yield* fleet.syncNow().pipe(Effect.forkChild);
        yield* Effect.promise(() => requested.promise);
        const second = yield* Effect.gen(function* () {
          yield* Deferred.succeed(secondStarted, undefined);
          return yield* fleet.syncNow();
        }).pipe(Effect.forkChild);
        yield* Deferred.await(secondStarted);
        yield* TestClock.adjust(0);
        response.resolve();
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        expect(events).toEqual(["start:1", "end:1", "start:2", "end:2"]);
      }),
    ),
  );

  it.effect.each([true, false])("ensureRepo uses the tracked clone and respects wait=%s", (wait) =>
    withServices(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const complete = yield* Deferred.make<void>();
        const created: ProjectId[] = [];
        const project = (projectId: ProjectId) => ({
          id: projectId,
          title: "App",
          workspaceRoot: "/code/app",
          defaultModelSelection: null,
          scripts: [],
          createdAt: timestamp(0),
          updatedAt: timestamp(0),
          deletedAt: null,
        });
        const tracker = yield* ProjectCloneTracker.make.pipe(
          Effect.provide(
            Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
              prepareClone: (input) =>
                Effect.succeed({
                  destinationPath: input.destinationPath,
                  remoteUrl: input.remoteUrl!,
                  cloneUrl: input.remoteUrl!,
                  repository: null,
                }),
              cloneRepository: (input, options) =>
                Effect.gen(function* () {
                  expect(created).toHaveLength(1);
                  expect(options?.timeoutMs).toBeNull();
                  yield* options!.onProgress!({
                    stage: "receiving",
                    percent: 40,
                    detail: "Receiving",
                  });
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(complete);
                  return {
                    cwd: input.destinationPath,
                    remoteUrl: input.remoteUrl!,
                    repository: null,
                  };
                }),
              discardClone: () => Effect.void,
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const fleet = yield* makeFleet({ dbPath: ":memory:", startBackgroundLoop: false });
          yield* fleet.updateConfig({ syncIntervalSeconds: 120 });
          expect((yield* fleet.status()).config.defaultCloneRoot).toBe("~/Code");
          yield* fleet.updateConfig({ defaultCloneRoot: "~/Pinned" });
          expect((yield* fleet.status()).config.defaultCloneRoot).toBe("~/Pinned");
          yield* fleet.updateConfig({ defaultCloneRoot: null });
          const catalog = yield* fleet.listRepos();
          expect(catalog.defaultCloneRoot).toBe("~/Code");
          expect(catalog.machines).toMatchObject([
            {
              environmentId: localEnv,
              label: "Local",
              reachable: true,
              lastSyncedAt: expect.any(String),
            },
          ]);
          const resultFiber = yield* fleet
            .ensureRepo({
              repository: "acme/app",
              destinationPath: "/code/app",
              remoteUrl: "https://user:secret@github.com/acme/app.git?token=secret",
              ...(wait ? {} : { wait: false }),
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(started);
          const projectId = created[0]!;
          expect(yield* tracker.get(projectId)).toMatchObject({ phase: "running", percent: 40 });
          const guard = yield* ProjectCloneTracker.rejectCommandsDuringClone(tracker, {
            type: "thread.create",
            projectId,
          }).pipe(Effect.flip);
          expect(guard.message).toBe("The repository is still being cloned.");
          if (wait) {
            expect(resultFiber.pollUnsafe()).toBeUndefined();
            yield* Deferred.succeed(complete, undefined);
            expect(yield* Fiber.join(resultFiber)).toMatchObject({
              status: "cloned",
              repository: "acme/app",
              projectId,
            });
            const repos = (yield* fleet.listRepos()).repos;
            expect(repos[0]?.presentOn).toMatchObject([{ projectId }]);
            expect(repos[0]?.remoteUrl).toBe("https://github.com/acme/app.git");
          } else {
            expect(yield* Fiber.join(resultFiber)).toMatchObject({
              status: "cloning",
              repository: "acme/app",
              projectId,
            });
            yield* Deferred.succeed(complete, undefined);
            yield* tracker.stream.pipe(
              Stream.filter((clones) => clones[0]?.phase === "done"),
              Stream.runHead,
            );
          }
        }).pipe(
          Effect.provideService(ProjectCloneTracker.ProjectCloneTracker, tracker),
          Effect.provide(
            Layer.mock(ProjectService.ProjectService)({
              create: (input) =>
                Effect.sync(() => {
                  created.push(input.projectId);
                  return project(input.projectId);
                }),
              update: (input) => Effect.succeed(project(input.projectId)),
            }),
          ),
        );
      }),
    ),
  );
});

it.effect.each(
  [false, true].flatMap((remote) =>
    (["full-access", "approval-required", "auto-accept-edits", "read-only"] as const).map(
      (access) => ({ remote, access }),
    ),
  ),
)("fleet MCP enforces access before local adds or forwarding (%j)", ({ remote, access }) => {
  const ensured: unknown[] = [];
  const forwarded: unknown[] = [];
  const result = {
    status: "cloning" as const,
    repository: "acme/app",
    projectId: ProjectId.make("project-app"),
    workspaceRoot: "/code/app",
    title: "App",
  };
  const serverLayer = McpHttpServer.toolkitRegistration(
    FleetMcpToolkit.FleetToolkit,
    FleetMcpToolkit.handlersLayer,
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
    Layer.provide(
      Layer.mock(FleetService.FleetService)({
        ensureRepo: (input) =>
          Effect.sync(() => {
            ensured.push(input);
            return result;
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(PeerForwarding.PeerForwarding)({
        call: (_scope, tool, environmentId, args) =>
          Effect.sync(() => {
            forwarded.push({ tool: tool.name, environmentId, args });
            return result as never;
          }),
      }),
    ),
  );
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const response = yield* server.callTool({
      name: "velo_fleet_ensure_repo",
      arguments: {
        repository: "acme/app",
        wait: false,
        ...(remote ? { environmentId: peerEnv } : {}),
      },
    });
    if (access !== "full-access") {
      expect(response.isError).toBe(true);
      expect(response.content).toMatchObject([
        { type: "text", text: expect.stringContaining("capability_denied") },
      ]);
      expect(ensured).toEqual([]);
      expect(forwarded).toEqual([]);
      return;
    }
    expect(response.isError).not.toBe(true);
    expect(response.content).toMatchObject([
      { type: "text", text: expect.stringContaining('"cloning"') },
    ]);
    if (remote) {
      expect(forwarded).toMatchObject([
        {
          tool: "velo_fleet_ensure_repo",
          environmentId: peerEnv,
          args: { repository: "acme/app", wait: false },
        },
      ]);
      expect(ensured).toEqual([]);
    } else {
      expect(ensured).toEqual([{ repository: "acme/app", wait: false }]);
    }
  }).pipe(
    Effect.provide(serverLayer),
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: localEnv,
      requestNamespace: "test:fleet",
      thread: undefined,
      client: {
        sessionId: "fleet-link",
        label: "Peer",
        access,
        linked: true,
      },
      capabilities: new Set(["orchestration"] as const),
      issuedAt: 0,
    }),
    Effect.provideService(
      McpSchema.McpServerClient,
      McpSchema.McpServerClient.of({
        clientId: 1,
        protocolVersion: "2025-06-18",
        clientCapabilities: {},
        clientInfo: { name: "fleet-test", version: "1" },
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "fleet-test", version: "1" },
        },
        getClient: Effect.die("unused"),
      }),
    ),
  );
});

it.effect(
  "usage pulls use only Cloudflare HTTPS with verified identity and a reminted feed token",
  () =>
    withServices(
      Effect.gen(function* () {
        const requests: { url: string; authorization: string | null }[] = [];
        const service = yield* makeFleet({
          dbPath: ":memory:",
          startBackgroundLoop: false,
          fetchFn: async (url, init) => {
            requests.push({
              url: String(url),
              authorization: new Headers(init?.headers).get("authorization"),
            });
            if (requests.length === 2) return new Response("expired", { status: 401 });
            // Encoded like the peer's route, with the undefined optionals live hub reads carry.
            return Response.json(
              encodeUsageWire({
                environmentId: peerEnv,
                label: "Peer",
                readAt: timestamp(1),
                sources: [
                  {
                    id: UsageLimitSourceId.make("hub"),
                    kind: "cliproxy",
                    label: "Hub",
                    checkedAt: timestamp(1),
                    accounts: [
                      {
                        id: "codex",
                        driver: ProviderDriverKind.make("codex"),
                        plan: undefined,
                        usageLimits: { checkedAt: timestamp(1), windows: [] },
                      },
                    ],
                    hubAccountStates: [
                      {
                        id: "codex",
                        driver: "codex",
                        disabled: false,
                        priority: 0,
                        unavailable: false,
                        status: undefined,
                        statusMessage: undefined,
                        windows: [],
                      },
                    ],
                  },
                ],
                providers: [],
              }),
            );
          },
        });
        const peer = publishedPeer(peerEnv);
        const reading = yield* service.readPeerUsage({
          ...peer,
          endpoints: [
            { kind: "tailscale", url: "https://peer.tailnet.ts.net" },
            { kind: "lan", url: "http://127.0.0.1:4773" },
            ...peer.endpoints,
          ],
        });
        expect(reading.environmentId).toBe(peerEnv);
        expect(reading.sources[0]?.accounts).toHaveLength(1);
        expect(reading.sources[0]?.hubAccountStates).toHaveLength(1);
        yield* service.readPeerUsage(peer);
        expect(probes).toEqual(["https://peer.example", "https://peer.example"]);
        expect(requests.map((request) => request.authorization)).toEqual([
          "Bearer feed-token-1",
          "Bearer feed-token-1",
          "Bearer feed-token-2",
        ]);
        expect(
          requests.every(
            (request) => request.url === "https://peer.example/api/velo/fleet/usage?maxAge=300000",
          ),
        ).toBe(true);
        const count = requests.length;
        answeringAs.set("peer.example", EnvironmentId.make("impostor"));
        expect((yield* service.readPeerUsage(peer).pipe(Effect.result))._tag).toBe("Failure");
        expect(requests).toHaveLength(count);
      }),
    ),
);

it.effect(
  "defaults clone root to ~/Velo when the legacy root is absent, honors ghqCloneLayout, and restores a single archived usable checkout",
  () =>
    withServices(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "mtalk-fleet-handoff-",
        });
        const archivedDir = path.join(tempDir, "archived-app");
        yield* fileSystem.makeDirectory(archivedDir, { recursive: true });
        NodeChildProcess.execFileSync("git", ["init", "--quiet", "--initial-branch=main"], {
          cwd: archivedDir,
        });
        yield* fileSystem.writeFileString(path.join(archivedDir, "README.md"), "# app\n");
        NodeChildProcess.execFileSync("git", ["add", "README.md"], { cwd: archivedDir });
        NodeChildProcess.execFileSync(
          "git",
          [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "--quiet",
            "-m",
            "init",
          ],
          { cwd: archivedDir },
        );

        const unarchived: Array<{ readonly projectId: ProjectId; readonly commandId: string }> = [];
        const archivedProjectId = ProjectId.make("project:archived-app");
        const identity = {
          canonicalKey: "github.com/acme/app",
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: "https://github.com/acme/app.git",
          },
          origin: {
            canonicalKey: "github.com/acme/app",
            remoteUrl: "https://github.com/acme/app.git",
          },
          rootPath: archivedDir,
        };
        const archivedStoreRow = {
          projectId: archivedProjectId,
          title: "app",
          workspaceRoot: archivedDir,
          defaultModelSelection: null,
          scripts: [],
          createdAt: timestamp(0),
          updatedAt: timestamp(0),
          archivedAt: timestamp(0),
          deletedAt: null,
        };

        // Default clone root is ~/Velo when the legacy root is absent, and honors ghqCloneLayout.
        yield* Effect.gen(function* () {
          const fleet = yield* makeFleet({ dbPath: ":memory:", startBackgroundLoop: false });
          expect((yield* fleet.status()).config.defaultCloneRoot).toBe("~/Velo");
          const preview = yield* fleet.previewCloneDestination({
            repository: "acme/app",
            remoteUrl: "https://github.com/acme/app.git",
          });
          // Usable archived checkout previews its actual workspaceRoot, not the default clone root.
          expect(preview.destinationPath).toBe(archivedDir);
          expect(preview.archivedProjectId).toBe(archivedProjectId);
          expect(preview.archivedHasUsableCheckout).toBe(true);

          const ensured = yield* fleet.ensureRepo({
            repository: "acme/app",
            remoteUrl: "https://github.com/acme/app.git",
            wait: false,
          });
          expect(ensured).toMatchObject({
            status: "already_present",
            projectId: archivedProjectId,
            workspaceRoot: archivedDir,
            restoredArchived: true,
          });
          // Repeated restore generates a distinct commandId so EventSink never silently deduplicates it.
          const ensuredAgain = yield* fleet.ensureRepo({
            repository: "acme/app",
            remoteUrl: "https://github.com/acme/app.git",
            wait: false,
          });
          expect(ensuredAgain.restoredArchived).toBe(true);
          expect(unarchived).toHaveLength(2);
          expect(unarchived[0]?.projectId).toBe(archivedProjectId);
          expect(unarchived[1]?.projectId).toBe(archivedProjectId);
          expect(unarchived[0]?.commandId).not.toBe(unarchived[1]?.commandId);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({
                addProjectBaseDirectory: "",
                ghqCloneLayout: true,
              }),
              Layer.mock(ProjectStore.ProjectStoreV2)({
                list: () => Effect.succeed([archivedStoreRow as never]),
              }),
              Layer.mock(ProjectService.ProjectService)({
                update: (input) =>
                  Effect.sync(() => {
                    if (input.archived === false) {
                      unarchived.push({ projectId: input.projectId, commandId: input.commandId });
                    }
                    return {
                      ...archivedStoreRow,
                      id: archivedProjectId,
                      archivedAt: null,
                    } as never;
                  }),
              }),
              Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
                resolve: () => Effect.succeed(identity as never),
              }),
            ),
          ),
        );
      }),
    ),
);

it.effect(
  "mtalk_handoff_ensure_repo requires linked full-access and rejects unsafe clone URLs",
  () =>
    withServices(
      Effect.gen(function* () {
        const ensuredCalls: Array<{
          readonly remoteUrl: string;
          readonly poll?: boolean | undefined;
        }> = [];
        const fleetMock = Layer.mock(FleetService.FleetService)({
          ensureRepo: (input) =>
            Effect.sync(() => {
              ensuredCalls.push({ remoteUrl: input.remoteUrl ?? "", poll: input.poll });
              return {
                status: "cloning" as const,
                repository: input.repository,
                projectId: ProjectId.make("project:cloned"),
                workspaceRoot: "/Users/me/Velo/app",
                title: "app",
              };
            }),
        });
        const callAs = (
          client:
            | { readonly linked?: boolean; readonly access: "full-access" | "approval-required" }
            | undefined,
          remoteUrl: string,
          poll?: boolean,
        ) =>
          Effect.gen(function* () {
            const scopeLayer = Layer.succeed(McpInvocationContext.McpInvocationContext, {
              environmentId: localEnv,
              requestNamespace: "test",
              thread: undefined,
              client:
                client === undefined
                  ? undefined
                  : {
                      sessionId: "sess-1",
                      label: "Peer",
                      access: client.access,
                      ...(client.linked ? { linked: true } : {}),
                    },
              issuedAt: 0,
              capabilities: new Set(["orchestration" as const]),
            });
            const deps = Layer.mergeAll(
              fleetMock,
              scopeLayer,
              Layer.mock(ThreadManagement.ThreadManagementService)({}),
            );
            const toolkit = yield* FleetMcpToolkit.FleetToolkit.pipe(
              Effect.provide(
                McpToolAccess.HandlersLayer.layer(FleetMcpToolkit.handlersLayer).pipe(
                  Layer.provide(deps),
                ),
              ),
            );
            const result = yield* toolkit
              .handle("mtalk_handoff_ensure_repo", {
                repository: "acme/app",
                remoteUrl,
                ...(poll === undefined ? {} : { poll }),
              })
              .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(deps));
            return result.at(-1)?.result;
          });

        // Unlinked client rejected
        expect(
          yield* callAs({ access: "full-access" }, "https://github.com/acme/app.git"),
        ).toMatchObject({
          code: "capability_denied",
        });
        // Limited link rejected
        expect(
          yield* callAs(
            { linked: true, access: "approval-required" },
            "https://github.com/acme/app.git",
          ),
        ).toMatchObject({ code: "capability_denied" });
        // Unsafe URLs rejected over full-access link
        for (const badUrl of [
          "file:///tmp/repo",
          "/tmp/repo",
          "ext::sh -c touch% /tmp/pwn",
          "http://example.com/acme/app.git",
          "-oProxyCommand=x@host:repo",
          "git@-oProxyCommand=x:repo",
        ]) {
          expect(
            yield* callAs({ linked: true, access: "full-access" }, badUrl),
            badUrl,
          ).toMatchObject({
            code: "invalid_request",
          });
        }
        expect(ensuredCalls).toEqual([]);
        // Valid HTTPS URL succeeds over full-access link and forwards poll flag
        expect(
          yield* callAs({ linked: true, access: "full-access" }, "https://github.com/acme/app.git"),
        ).toMatchObject({ status: "cloning", repository: "acme/app" });
        expect(
          yield* callAs(
            { linked: true, access: "full-access" },
            "https://github.com/acme/app.git",
            true,
          ),
        ).toMatchObject({ status: "cloning", repository: "acme/app" });
        expect(ensuredCalls).toEqual([
          { remoteUrl: "https://github.com/acme/app.git", poll: undefined },
          { remoteUrl: "https://github.com/acme/app.git", poll: true },
        ]);

        // mtalk_handoff_preview_clone also rejects unlinked callers at handler level.
        const unlinkedDeps = Layer.mergeAll(
          fleetMock,
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId: localEnv,
            requestNamespace: "test",
            thread: undefined,
            client: { sessionId: "sess-1", label: "Local", access: "full-access" },
            issuedAt: 0,
            capabilities: new Set(["orchestration" as const]),
          }),
        );
        const previewToolkit = yield* FleetMcpToolkit.FleetToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(FleetMcpToolkit.handlersLayer).pipe(
              Layer.provide(unlinkedDeps),
            ),
          ),
        );
        const previewDenied = yield* previewToolkit
          .handle("mtalk_handoff_preview_clone", {
            repository: "acme/app",
            remoteUrl: "https://github.com/acme/app.git",
          })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(unlinkedDeps));
        expect(previewDenied.at(-1)?.result).toMatchObject({ code: "capability_denied" });
      }),
    ),
);

it.effect(
  "ensureRepo poll fails fast on failed clones without retrying, and rejects different-repo path collisions",
  () =>
    withServices(
      Effect.gen(function* () {
        const failedProjectId = ProjectId.make("project:failed-clone");
        let retries = 0;
        const failedSnapshot: ProjectCloneSnapshot = {
          projectId: failedProjectId,
          remoteUrl: "https://github.com/acme/private.git",
          destinationPath: "/Users/me/Velo/private",
          repository: null,
          phase: "failed",
          stage: "receiving",
          detail: null,
          percent: null,
          startedAt: timestamp(0),
          endedAt: timestamp(1),
          error: "Permission denied (publickey).",
          sequence: 1,
        };
        const pollError = yield* Effect.gen(function* () {
          const fleet = yield* makeFleet({ dbPath: ":memory:", startBackgroundLoop: false });
          return yield* fleet
            .ensureRepo({
              repository: "acme/private",
              remoteUrl: "https://github.com/acme/private.git",
              wait: false,
              poll: true,
            })
            .pipe(Effect.flip);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ProjectStore.ProjectStoreV2)({
                list: () =>
                  Effect.succeed([
                    {
                      projectId: failedProjectId,
                      title: "private",
                      workspaceRoot: "/Users/me/Velo/private",
                      defaultModelSelection: null,
                      scripts: [],
                      createdAt: timestamp(0),
                      updatedAt: timestamp(0),
                      archivedAt: null,
                      deletedAt: null,
                    } as never,
                  ]),
              }),
              Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
                get: (id) => Effect.succeed(id === failedProjectId ? failedSnapshot : null),
                retry: () =>
                  Effect.sync(() => {
                    retries += 1;
                    return true;
                  }),
              }),
            ),
          ),
        );
        expect(pollError.message).toContain("Permission denied (publickey).");
        expect(retries).toBe(0);

        // A running clone for alice/app at /tmp/shared/app must NOT be joined by bob/app.
        const aliceProjectId = ProjectId.make("project:alice-app");
        const aliceRunning: ProjectCloneSnapshot = {
          projectId: aliceProjectId,
          remoteUrl: "https://github.com/alice/app.git",
          destinationPath: "/tmp/shared/app",
          repository: null,
          phase: "running",
          stage: "receiving",
          detail: null,
          percent: 20,
          startedAt: timestamp(0),
          endedAt: null,
          error: null,
          sequence: 1,
        };
        const collisionError = yield* Effect.gen(function* () {
          const fleet = yield* makeFleet({ dbPath: ":memory:", startBackgroundLoop: false });
          return yield* fleet
            .ensureRepo({
              repository: "bob/app",
              remoteUrl: "https://github.com/bob/app.git",
              destinationPath: "/tmp/shared/app",
              wait: false,
            })
            .pipe(Effect.flip);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ProjectStore.ProjectStoreV2)({
                list: () =>
                  Effect.succeed([
                    {
                      projectId: aliceProjectId,
                      title: "app",
                      workspaceRoot: "/tmp/shared/app",
                      defaultModelSelection: null,
                      scripts: [],
                      createdAt: timestamp(0),
                      updatedAt: timestamp(0),
                      archivedAt: null,
                      deletedAt: null,
                    } as never,
                  ]),
              }),
              Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
                get: (id) => Effect.succeed(id === aliceProjectId ? aliceRunning : null),
                start: () =>
                  Effect.fail(
                    new SourceControlRepositoryError({
                      provider: SourceControlProviderKind.make("github"),
                      operation: "cloneRepository",
                      detail: "Destination already exists.",
                    }),
                  ),
              }),
            ),
          ),
        );
        expect(collisionError.message).toContain("already being cloned for another repository");
      }),
    ),
);

it.effect(
  "previewCloneDestination advertises the tracked folder for both running and cancelled/failed clones",
  () =>
    withServices(
      Effect.gen(function* () {
        for (const phase of ["running", "cancelled", "failed"] as const) {
          const projectId = ProjectId.make(`project:custom-${phase}`);
          const customPath = `/review-custom-folder/${phase}-app`;
          const snapshot: ProjectCloneSnapshot = {
            projectId,
            remoteUrl: "https://github.com/acme/app.git",
            destinationPath: customPath,
            repository: null,
            phase,
            stage: "receiving",
            detail: null,
            percent: phase === "running" ? 40 : null,
            startedAt: timestamp(0),
            endedAt: phase === "running" ? null : timestamp(1),
            error: phase === "failed" ? "network reset" : null,
            sequence: 1,
          };
          const preview = yield* Effect.gen(function* () {
            const fleet = yield* makeFleet({ dbPath: ":memory:", startBackgroundLoop: false });
            return yield* fleet.previewCloneDestination({
              repository: "acme/app",
              remoteUrl: "https://github.com/acme/app.git",
            });
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(ProjectStore.ProjectStoreV2)({
                  list: () =>
                    Effect.succeed([
                      {
                        projectId,
                        title: "app",
                        workspaceRoot: customPath,
                        defaultModelSelection: null,
                        scripts: [],
                        createdAt: timestamp(0),
                        updatedAt: timestamp(0),
                        archivedAt: null,
                        deletedAt: null,
                      } as never,
                    ]),
                }),
                Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
                  get: (id) => Effect.succeed(id === projectId ? snapshot : null),
                }),
              ),
            ),
          );
          expect(preview.destinationPath, phase).toBe(customPath);
          expect(preview.displayPath, phase).toBe(customPath);
        }
      }),
    ),
);

it.effect("a silent first address leaves time to query another host route", () =>
  withServices(
    Effect.gen(function* () {
      viewFromNonHost();
      fleetView = {
        ...fleetView,
        environments: fleetView.environments.map((peer) =>
          peer.environmentId !== hostEnv
            ? peer
            : {
                ...peer,
                endpoints: [
                  { kind: "tailscale" as const, url: "https://silent.example" },
                  ...peer.endpoints,
                ],
              },
        ),
      };
      answeringAs.set("silent.example", hostEnv);
      const stalled = Promise.withResolvers<void>();
      const service = yield* makeFleet({
        dbPath: ":memory:",
        startBackgroundLoop: false,
        fetchFn: async (url, init) => {
          if (String(url).includes("silent.example")) {
            stalled.resolve();
            return new Promise<Response>((_, reject) =>
              init?.signal?.addEventListener("abort", () => reject(new Error("timeout"))),
            );
          }
          return Response.json({
            matches: [searchMatch(peerEnv, 2)],
            indexUpdatedAt: timestamp(5000),
          });
        },
      });
      const query = yield* Effect.forkChild(service.search({ query: "deploy" }));
      yield* Effect.promise(() => stalled.promise);
      yield* TestClock.adjust("2501 millis");
      const result = yield* Fiber.join(query);
      expect(result.searchHost?.reachable).toBe(true);
      expect(result.matches.map((match) => match.environmentId)).toEqual([peerEnv]);
    }),
  ),
);
