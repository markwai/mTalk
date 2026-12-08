// @effect-diagnostics-next-line nodeBuiltinImport:off -- Random UUID for newly cloned project registration.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Runs `git clone` for auto-clone on demand.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Local clone directory check.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Path resolution for SQLite & clone targets.
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  CommandId,
  FleetError,
  FleetFeedCursor,
  FleetFeedPayload,
  MTALK_FLEET_FEED_ROUTE,
  ProjectId,
  type FleetConfig,
  type FleetFeedQuery,
  type FleetConfigPatch,
  type FleetEnsureRepoInput,
  type FleetEnsureRepoResult,
  type FleetImportReposJsonInput,
  type FleetImportReposJsonResult,
  type FleetListReposResult,
  type FleetSearchInput,
  type FleetSearchResult,
  type FleetStatusResult,
  type FleetSyncNowResult,
  type FleetUpsertRepoInput,
  type MtalkPublishedEnvironment,
} from "@t3tools/contracts";
import { sortPublishedEndpoints } from "@t3tools/shared/mtalk/githubApp";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as FleetProfileService from "../remote/FleetProfileService.ts";
import { FleetIndexDb, expandHomeDir } from "./FleetIndexDb.ts";
import {
  defaultRemoteUrlForRepo,
  normalizeRepoIdentifier,
  fleetRepositoryIdentity,
} from "./FleetRepository.ts";
import { scanLocalState } from "./FleetIndexer.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);
const decodeFeedPayload = Schema.decodeUnknownEffect(FleetFeedPayload);
const isFleetError = Schema.is(FleetError);
const nowIsoEffect = Effect.map(DateTime.now, DateTime.formatIso);

const encodeFeedCursor = Schema.encodeSync(Schema.fromJsonString(Schema.NullOr(FleetFeedCursor)));

const PEER_FETCH_TIMEOUT = Duration.seconds(10);
const MAX_PAGES_PER_CYCLE = 20;

export interface FleetServiceShape {
  readonly search: (input: FleetSearchInput) => Effect.Effect<FleetSearchResult, FleetError>;
  readonly status: () => Effect.Effect<FleetStatusResult, FleetError>;
  readonly updateConfig: (patch: FleetConfigPatch) => Effect.Effect<FleetConfig, FleetError>;
  readonly syncNow: () => Effect.Effect<FleetSyncNowResult, FleetError>;
  readonly getLocalFeed: (input: FleetFeedQuery) => Effect.Effect<FleetFeedPayload, FleetError>;
  readonly listRepos: () => Effect.Effect<FleetListReposResult, FleetError>;
  readonly upsertRepo: (
    input: FleetUpsertRepoInput,
  ) => Effect.Effect<FleetListReposResult, FleetError>;
  readonly importReposJson: (
    input: FleetImportReposJsonInput,
  ) => Effect.Effect<FleetImportReposJsonResult, FleetError>;
  readonly ensureRepo: (
    input: FleetEnsureRepoInput,
  ) => Effect.Effect<FleetEnsureRepoResult, FleetError>;
}

export class FleetService extends Context.Service<FleetService, FleetServiceShape>()(
  "t3/mtalk/fleet/FleetService",
) {}

export interface ParsedReposJson {
  readonly roots: Record<string, string>;
  readonly repos: ReadonlyArray<{
    readonly repository: string;
    readonly remoteUrl: string | null;
    readonly dir: string | null;
    readonly path: string | null;
    readonly skip: boolean;
  }>;
}

/** Parse `~/.agent-config/repos.json` compatible format `{ roots?: {...}, repos: [...] }`. */
export function parseReposJsonText(jsonText: string): ParsedReposJson {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch (cause) {
    throw new FleetError({ message: "Invalid JSON in repos catalog import.", cause });
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new FleetError({ message: "repos.json must be a JSON object with a `repos` array." });
  }
  const obj = raw as Record<string, unknown>;
  const roots: Record<string, string> = {};
  if (obj.roots && typeof obj.roots === "object" && !Array.isArray(obj.roots)) {
    for (const [k, v] of Object.entries(obj.roots as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim().length > 0) {
        roots[k.trim()] = v.trim();
      }
    }
  }
  const repos: ParsedReposJson["repos"][number][] = [];
  const pushRepoRecord = (rawRepo: string, rec: Record<string, unknown>) => {
    const normalized = normalizeRepoIdentifier(rawRepo);
    if (!normalized) return;
    repos.push({
      repository: normalized,
      remoteUrl:
        typeof rec.remoteUrl === "string" && rec.remoteUrl.trim().length > 0
          ? rec.remoteUrl.trim()
          : defaultRemoteUrlForRepo(normalized),
      dir: typeof rec.dir === "string" && rec.dir.trim().length > 0 ? rec.dir.trim() : null,
      path: typeof rec.path === "string" && rec.path.trim().length > 0 ? rec.path.trim() : null,
      skip: rec.skip === true,
    });
  };

  if (Array.isArray(obj.repos)) {
    for (const item of obj.repos) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const rawRepo =
        typeof rec.repo === "string"
          ? rec.repo
          : typeof rec.repository === "string"
            ? rec.repository
            : null;
      if (rawRepo) pushRepoRecord(rawRepo, rec);
    }
  } else if (obj.repos && typeof obj.repos === "object") {
    for (const [repoKey, value] of Object.entries(obj.repos as Record<string, unknown>)) {
      const rec =
        value && typeof value === "object" && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : {};
      pushRepoRecord(repoKey, rec);
    }
  } else {
    throw new FleetError({
      message: "repos.json must contain a `repos` object map or array.",
    });
  }

  return { roots, repos };
}

export function resolveCloneDestination(input: {
  readonly repository: string;
  readonly explicitDestinationPath?: string;
  readonly catalogDir?: string | null;
  readonly catalogPath?: string | null;
  readonly config: FleetConfig;
}): string {
  if (input.explicitDestinationPath && input.explicitDestinationPath.trim().length > 0) {
    return NodePath.resolve(expandHomeDir(input.explicitDestinationPath.trim()));
  }
  const override = input.config.repoOverrides.find(
    (entry) => normalizeRepoIdentifier(entry.repository) === input.repository,
  );
  if (override?.path) {
    return NodePath.resolve(expandHomeDir(override.path));
  }
  if (input.catalogPath) {
    return NodePath.resolve(expandHomeDir(input.catalogPath));
  }
  const repoName = input.repository.split("/").at(-1) ?? input.repository;
  const dirName = override?.dir ?? input.catalogDir ?? repoName;
  const root = expandHomeDir(input.config.defaultCloneRoot);
  return NodePath.resolve(NodePath.join(root, dirName));
}

export interface FleetServiceOptions {
  /** Override SQLite path (useful in tests, e.g. `:memory:` or temp path). */
  readonly dbPath?: string;
  /** Disable background timer fiber (useful in deterministic unit/integration tests). */
  readonly startBackgroundLoop?: boolean;
  /** Optional custom fetch implementation for peer feed pulls. */
  readonly fetchFn?: typeof fetch;
}

export const make = Effect.fn("FleetService.make")(function* (options: FleetServiceOptions = {}) {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverEnv = yield* ServerEnvironment.ServerEnvironment;
  const profileOption = yield* Effect.serviceOption(FleetProfileService.FleetProfileService);
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const projectServiceOption = yield* Effect.serviceOption(ProjectService.ProjectService);
  const repoResolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const sql = yield* SqlClient.SqlClient;

  const dbPath =
    options.dbPath ?? NodePath.join(NodePath.dirname(serverConfig.dbPath), "fleet-index.sqlite");
  const db = new FleetIndexDb(dbPath);
  yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));

  const fetchImpl = options.fetchFn ?? globalThis.fetch;

  const getLocalIdentity = serverEnv.getDescriptor.pipe(
    Effect.map((desc) => ({
      environmentId: desc.environmentId,
      label: desc.label || "This machine",
    })),
  );

  const indexLocalNow = Effect.fn("FleetService.indexLocalNow")(function* () {
    const { environmentId, label } = yield* getLocalIdentity;
    const since = db.getPeerCursor(environmentId);
    const delta = yield* scanLocalState({ since }).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provideService(ProjectStore.ProjectStoreV2, projectStore),
      Effect.provideService(RepositoryIdentityResolver.RepositoryIdentityResolver, repoResolver),
    );
    const nowIso = yield* nowIsoEffect;
    const stats = yield* Effect.try({
      try: () =>
        db.ingestFeed({
          environmentId,
          label,
          isLocal: true,
          syncedAt: nowIso,
          nextCursor: delta.nextCursor,
          threads: delta.threads,
          items: delta.items,
          repos: delta.repos,
        }),
      catch: (cause) => new FleetError({ message: "Failed to ingest local fleet delta.", cause }),
    });
    if (stats.threadsUpserted > 0 || stats.itemsUpserted > 0) {
      yield* Effect.logInfo(
        `[mtalk:fleet] indexed ${stats.threadsUpserted} threads, ${stats.itemsUpserted} items, ${delta.repos.length} repos`,
      );
    }
    return stats;
  });

  const fetchFeedPage = (feedUrl: URL, token: string) =>
    Effect.tryPromise({
      try: async (signal) => {
        const res = await fetchImpl(feedUrl.toString(), {
          method: "GET",
          headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
          signal,
        });
        if (res.status === 401 || res.status === 403) return { unauthorized: true as const };
        if (!res.ok) throw new Error(`HTTP ${res.status} from ${feedUrl.origin}`);
        return { unauthorized: false as const, body: (await res.json()) as unknown };
      },
      catch: (cause) =>
        cause instanceof Error ? cause.message : "Failed to fetch fleet feed from peer",
    }).pipe(
      Effect.timeoutOption(PEER_FETCH_TIMEOUT),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail("Timed out fetching fleet feed from peer"),
          onSome: Effect.succeed,
        }),
      ),
    );

  // Feed tokens are per peer and live in memory; a restart of either side mints a new one.
  const feedTokens = new Map<string, string>();
  const workingBaseUrls = new Map<string, string>();

  const pullPeerFrom = Effect.fn("FleetService.pullPeerFrom")(function* (
    profile: FleetProfileService.FleetProfileServiceShape,
    peer: MtalkPublishedEnvironment,
    baseUrl: string,
  ) {
    let minted = false;
    for (let page = 0; page < MAX_PAGES_PER_CYCLE; page++) {
      let token = feedTokens.get(peer.environmentId);
      if (token === undefined) {
        const issued = yield* profile
          .mintFeedCredential({ targetBaseUrl: baseUrl, expectedEnvironmentId: peer.environmentId })
          .pipe(Effect.mapError((error) => error.message));
        minted = true;
        token = issued.pairingCode;
        feedTokens.set(peer.environmentId, token);
      }

      const feedUrl = new URL(MTALK_FLEET_FEED_ROUTE, baseUrl);
      const cursor = db.getPeerCursor(peer.environmentId);
      if (cursor) feedUrl.searchParams.set("since", cursor);
      const cursors = db.getPeerFeedCursors(peer.environmentId);
      for (const key of ["threadCursor", "itemCursor"] as const) {
        if (cursors[key] !== undefined)
          feedUrl.searchParams.set(key, encodeFeedCursor(cursors[key]));
      }

      const response = yield* fetchFeedPage(feedUrl, token);
      if (response.unauthorized) {
        feedTokens.delete(peer.environmentId);
        if (minted) return yield* Effect.fail("Peer refused the fleet feed credential");
        // A peer that restarted forgets its tokens; mint once and retry this page.
        page--;
        minted = true;
        continue;
      }

      const decoded = yield* decodeFeedPayload(response.body).pipe(
        Effect.mapError(() => "Peer returned incompatible fleet feed payload"),
      );
      if (decoded.environmentId !== peer.environmentId) {
        return yield* Effect.fail("Peer returned mismatched environment identity");
      }
      const syncedAt = yield* nowIsoEffect;
      if (!db.ingestPeerPage({ ...decoded, label: peer.label || decoded.label }, syncedAt)) break;
    }
  });

  const pullPeer = Effect.fn("FleetService.pullPeer")(function* (
    profile: FleetProfileService.FleetProfileServiceShape,
    peer: MtalkPublishedEnvironment,
  ) {
    const remembered = workingBaseUrls.get(peer.environmentId);
    const baseUrls = [
      ...new Set([
        ...(remembered ? [remembered] : []),
        ...sortPublishedEndpoints(peer.endpoints).map((endpoint) => endpoint.url),
      ]),
    ];
    if (baseUrls.length === 0) return yield* Effect.fail("This Mac publishes no address");
    let lastError = "Peer unreachable";
    for (const baseUrl of baseUrls) {
      const result = yield* pullPeerFrom(profile, peer, baseUrl).pipe(Effect.result);
      if (Result.isSuccess(result)) {
        workingBaseUrls.set(peer.environmentId, baseUrl);
        return;
      }
      lastError = result.failure;
      if (workingBaseUrls.get(peer.environmentId) === baseUrl) {
        workingBaseUrls.delete(peer.environmentId);
      }
    }
    return yield* Effect.fail(lastError);
  });

  const syncPeersNow = Effect.fn("FleetService.syncPeersNow")(function* () {
    const config = db.getConfig();
    if (Option.isNone(profileOption)) return { syncedPeers: 0, failedPeers: 0 };
    const profile = profileOption.value;
    const view = yield* profile.searchHostView;
    if (view.searchHost?.environmentId !== view.localEnvironmentId) {
      // Only the search host keeps other Macs' rows. Wait for a signed-in sync before dropping
      // them, so a failed keychain read cannot throw a whole mirror away.
      if (view.fleetKnown) {
        const dropped = db.dropMirroredPeers();
        feedTokens.clear();
        workingBaseUrls.clear();
        if (dropped > 0) {
          yield* Effect.logInfo(`[mtalk:fleet] not the search host; dropped ${dropped} mirrors`);
        }
      }
      return { syncedPeers: 0, failedPeers: 0 };
    }

    const peers = view.environments.filter(
      (environment) => environment.environmentId !== view.localEnvironmentId,
    );
    if (view.fleetKnown) {
      // A Mac that left the fleet is dropped from the mirror.
      const fleetIds = new Set<string>(peers.map((peer) => peer.environmentId));
      for (const environmentId of db.listMirroredPeerIds()) {
        if (!fleetIds.has(environmentId)) {
          db.dropPeer(environmentId);
          feedTokens.delete(environmentId);
          workingBaseUrls.delete(environmentId);
        }
      }
    }

    let syncedPeers = 0;
    let failedPeers = 0;
    for (const peer of peers) {
      const result = yield* pullPeer(profile, peer).pipe(Effect.result);
      if (Result.isSuccess(result)) {
        syncedPeers += 1;
      } else {
        db.markPeerUnreachable(peer.environmentId, peer.label, result.failure);
        failedPeers += 1;
      }
    }

    db.enforceDiskBudget(config.maxMirrorBytes);
    return { syncedPeers, failedPeers };
  });

  const syncNow: FleetServiceShape["syncNow"] = Effect.fn("FleetService.syncNow")(function* () {
    const local = yield* indexLocalNow();
    const peers = yield* syncPeersNow();
    return {
      indexedLocalThreads: local.threadsUpserted,
      indexedLocalItems: local.itemsUpserted,
      syncedPeers: peers.syncedPeers,
      failedPeers: peers.failedPeers,
    };
  });

  const search: FleetServiceShape["search"] = Effect.fn("FleetService.search")(function* (
    input: FleetSearchInput,
  ) {
    const { environmentId } = yield* getLocalIdentity;
    if (!db.hasIndexedPeer(environmentId)) {
      yield* indexLocalNow().pipe(Effect.ignore);
    }
    const matches = db.search(input, environmentId);
    const indexUpdatedAt = db.getIndexUpdatedAt();
    return {
      matches,
      indexUpdatedAt,
    };
  });

  const status: FleetServiceShape["status"] = Effect.fn("FleetService.status")(function* () {
    const { environmentId, label } = yield* getLocalIdentity;
    if (!db.hasIndexedPeer(environmentId)) {
      yield* indexLocalNow().pipe(Effect.ignore);
    }
    const searchHost = Option.isSome(profileOption)
      ? (yield* profileOption.value.searchHostView).searchHost
      : null;
    return {
      ...db.getStatus(environmentId, label),
      searchHost,
      isSearchHost: searchHost?.environmentId === environmentId,
    };
  });

  const updateConfig: FleetServiceShape["updateConfig"] = Effect.fn("FleetService.updateConfig")(
    function* (patch: FleetConfigPatch) {
      return yield* Effect.try({
        try: () => {
          const next = db.updateConfig(patch);
          db.enforceDiskBudget(next.maxMirrorBytes);
          return next;
        },
        catch: (cause) => new FleetError({ message: "Failed to update fleet config.", cause }),
      });
    },
  );

  const getLocalFeed: FleetServiceShape["getLocalFeed"] = Effect.fn("FleetService.getLocalFeed")(
    function* (input: FleetFeedQuery) {
      yield* indexLocalNow().pipe(Effect.ignore);
      const { environmentId, label } = yield* getLocalIdentity;
      const generatedAt = yield* nowIsoEffect;
      return db.exportLocalFeed({
        localEnvironmentId: environmentId,
        localLabel: label,
        ...input,
        limit: input.limit ?? 500,
        generatedAt,
      });
    },
  );

  const listRepos: FleetServiceShape["listRepos"] = Effect.fn("FleetService.listRepos")(
    function* () {
      const { environmentId } = yield* getLocalIdentity;
      if (!db.hasIndexedPeer(environmentId)) {
        yield* indexLocalNow().pipe(Effect.ignore);
      }
      return {
        defaultCloneRoot: db.getConfig().defaultCloneRoot,
        repos: db.listRepos(),
      };
    },
  );

  const upsertRepo: FleetServiceShape["upsertRepo"] = Effect.fn("FleetService.upsertRepo")(
    function* (input: FleetUpsertRepoInput) {
      const nowIso = yield* nowIsoEffect;
      return yield* Effect.try({
        try: () => {
          db.upsertCatalogRepo(input, nowIso);
          return {
            defaultCloneRoot: db.getConfig().defaultCloneRoot,
            repos: db.listRepos(),
          };
        },
        catch: (cause) =>
          isFleetError(cause)
            ? cause
            : new FleetError({
                message: cause instanceof Error ? cause.message : "Failed to save catalog repo.",
                cause,
              }),
      });
    },
  );

  const importReposJson: FleetServiceShape["importReposJson"] = Effect.fn(
    "FleetService.importReposJson",
  )(function* (input: FleetImportReposJsonInput) {
    const nowIso = yield* nowIsoEffect;
    return yield* Effect.try({
      try: () => {
        const parsed = parseReposJsonText(input.jsonText);
        let config = db.getConfig();
        if (input.machineKey && parsed.roots[input.machineKey]) {
          config = db.updateConfig({ defaultCloneRoot: parsed.roots[input.machineKey]! });
        } else if (!input.machineKey && Object.keys(parsed.roots).length === 1) {
          const singleRoot = Object.values(parsed.roots)[0];
          if (singleRoot) {
            config = db.updateConfig({ defaultCloneRoot: singleRoot });
          }
        }
        for (const repo of parsed.repos) {
          db.upsertCatalogRepo(
            {
              repository: repo.repository,
              remoteUrl: repo.remoteUrl,
              dir: repo.dir,
              path: repo.path,
              skip: repo.skip,
            },
            nowIso,
          );
        }
        return {
          importedCount: parsed.repos.length,
          defaultCloneRoot: config.defaultCloneRoot,
        };
      },
      catch: (cause) =>
        isFleetError(cause)
          ? cause
          : new FleetError({ message: "Failed to import repos.json.", cause }),
    });
  });

  const ensureRepo: FleetServiceShape["ensureRepo"] = Effect.fn("FleetService.ensureRepo")(
    function* (input: FleetEnsureRepoInput) {
      const normalized = normalizeRepoIdentifier(input.repository);
      if (!normalized) {
        return yield* new FleetError({
          message: `Invalid repository "${input.repository}". Expected "owner/repo" or a git remote URL.`,
        });
      }

      const { environmentId } = yield* getLocalIdentity;
      const config = db.getConfig();
      const catalogEntry = db.listRepos().find((r) => r.repository === normalized);

      // 1. Check if any local registered project already matches this repository.
      const existingProjects = yield* projectStore.list().pipe(Effect.orElseSucceed(() => []));
      for (const project of existingProjects) {
        const identity = yield* repoResolver
          .resolve(project.workspaceRoot)
          .pipe(Effect.orElseSucceed(() => null));
        const projectRepo = fleetRepositoryIdentity(identity).repository;
        if (projectRepo === normalized) {
          const nowIso = yield* nowIsoEffect;
          db.recordRepoPresence({
            repository: normalized,
            environmentId,
            projectId: project.projectId,
            workspaceRoot: project.workspaceRoot,
            title: project.title,
            remoteUrl:
              fleetRepositoryIdentity(identity).remoteUrl ?? catalogEntry?.remoteUrl ?? null,
            nowIso,
          });
          return {
            status: "already_present" as const,
            repository: normalized,
            projectId: project.projectId,
            workspaceRoot: project.workspaceRoot,
            title: project.title,
          };
        }
      }

      // 2. Resolve destination path from explicit arg -> machine override -> catalog -> defaultCloneRoot.
      const destinationPath = resolveCloneDestination({
        repository: normalized,
        ...(input.destinationPath !== undefined
          ? { explicitDestinationPath: input.destinationPath }
          : {}),
        catalogDir: catalogEntry?.dir ?? null,
        catalogPath: catalogEntry?.path ?? null,
        config,
      });

      const existingAtPath = existingProjects.find(
        (p) => NodePath.resolve(p.workspaceRoot) === destinationPath,
      );
      if (existingAtPath) {
        return {
          status: "already_present" as const,
          repository: normalized,
          projectId: existingAtPath.projectId,
          workspaceRoot: existingAtPath.workspaceRoot,
          title: existingAtPath.title,
        };
      }

      const remoteUrl =
        input.remoteUrl ??
        catalogEntry?.remoteUrl ??
        (input.repository.includes("://") || input.repository.startsWith("git@")
          ? input.repository
          : defaultRemoteUrlForRepo(normalized));

      const title =
        input.title ?? catalogEntry?.title ?? (normalized.split("/").at(-1) || normalized);
      let cloned = false;

      // 3. Clone if directory doesn't already exist on disk.
      if (!NodeFS.existsSync(NodePath.join(destinationPath, ".git"))) {
        NodeFS.mkdirSync(NodePath.dirname(destinationPath), { recursive: true });
        yield* Effect.tryPromise({
          try: async () => {
            await execFileAsync("git", ["clone", remoteUrl, destinationPath], {
              timeout: 180_000,
            });
          },
          catch: (cause) =>
            new FleetError({
              message: `git clone failed for ${normalized} into ${destinationPath}: ${
                cause instanceof Error ? cause.message : String(cause)
              }`,
              cause,
            }),
        });
        cloned = true;
      }

      // 4. Register project in mTalk (if ProjectService is wired in this runtime).
      const projectId = ProjectId.make(NodeCrypto.randomUUID());
      if (Option.isSome(projectServiceOption)) {
        yield* projectServiceOption.value
          .create({
            commandId: CommandId.make(`fleet-ensure-repo:${projectId}`),
            projectId,
            title,
            workspaceRoot: destinationPath,
            createWorkspaceRootIfMissing: false,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new FleetError({
                  message: `Cloned ${normalized} to ${destinationPath}, but project registration failed.`,
                  cause,
                }),
            ),
          );
      }

      const nowIso = yield* nowIsoEffect;
      db.recordRepoPresence({
        repository: normalized,
        environmentId,
        projectId,
        workspaceRoot: destinationPath,
        title,
        remoteUrl,
        nowIso,
      });

      return {
        status: cloned ? ("cloned" as const) : ("already_present" as const),
        repository: normalized,
        projectId,
        workspaceRoot: destinationPath,
        title,
      };
    },
  );

  // Background periodic indexing + peer mirror pull loop.
  if (options.startBackgroundLoop !== false) {
    yield* Effect.gen(function* () {
      yield* Effect.sleep(Duration.seconds(3));
      yield* indexLocalNow().pipe(Effect.ignoreCause({ log: true }));
      yield* syncPeersNow().pipe(Effect.ignoreCause({ log: true }));
      return yield* Effect.forever(
        Effect.gen(function* () {
          yield* Effect.sleep(Duration.seconds(Math.max(15, db.getConfig().syncIntervalSeconds)));
          yield* indexLocalNow().pipe(Effect.ignoreCause({ log: true }));
          yield* syncPeersNow().pipe(Effect.ignoreCause({ log: true }));
        }),
      );
    }).pipe(Effect.ignoreCause({ log: true }), Effect.forkScoped);
  }

  return FleetService.of({
    search,
    status,
    updateConfig,
    syncNow,
    getLocalFeed,
    listRepos,
    upsertRepo,
    importReposJson,
    ensureRepo,
  });
});

export const layer = Layer.effect(FleetService, make());

export const makeLayer = (options: FleetServiceOptions) =>
  Layer.effect(FleetService, make(options));
