// oxlint-disable-next-line effecttsgo/node-builtin-import -- Random UUID for newly cloned project registration.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Local clone directory check.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Path resolution for SQLite & clone targets.
import * as NodePath from "node:path";

import {
  CommandId,
  FleetError,
  FleetFeedCursor,
  FleetFeedPayload,
  FleetUsageReading,
  VELO_FLEET_USAGE_ROUTE,
  VELO_FLEET_SETTINGS_POKE_ROUTE,
  FleetListReposResult,
  FleetSearchResult,
  VELO_FLEET_FEED_ROUTE,
  VELO_FLEET_REPOS_ROUTE,
  VELO_FLEET_SEARCH_ROUTE,
  ProjectId,
  type EnvironmentId,
  type FleetConfig,
  type FleetFeedQuery,
  type FleetConfigPatch,
  type RepositoryIdentity,
  type FleetEnsureRepoInput,
  type FleetEnsureRepoResult,
  type FleetImportReposJsonInput,
  type FleetImportReposJsonResult,
  type FleetPreviewCloneInput,
  type FleetPreviewCloneResult,
  type FleetRepoEntry,
  type FleetSearchInput,
  type FleetSearchMatch,
  type FleetStatusResult,
  type FleetSyncNowResult,
  type FleetUpsertRepoInput,
  type VeloPublishedEnvironment,
} from "@t3tools/contracts";
import { cloneUrlRepositoryPath, withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import { carriesLinkCredentials } from "@t3tools/shared/hostClassification";
import {
  isRedirectResponse,
  probeEnvironmentIdentity,
  sortPublishedEndpoints,
} from "@t3tools/shared/velo/githubApp";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import { isLegacyApiFallbackResponse, legacyApiRoute } from "@t3tools/shared/legacyIdentity";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as ServerSettings from "../../serverSettings.ts";
import { hasUsableCheckoutSync } from "../../project/ProjectCloneStart.ts";
import * as ProjectCloneStart from "../../project/ProjectCloneStart.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as FleetDiagnostics from "../FleetDiagnostics.ts";
import * as FleetProfileService from "../remote/FleetProfileService.ts";
import { defaultCloneRoot, FleetIndexDb, expandHomeDir } from "./FleetIndexDb.ts";
import {
  defaultRemoteUrlForRepo,
  normalizeRepoIdentifier,
  fleetRepositoryIdentity,
} from "./FleetRepository.ts";
import { scanLocalState } from "./FleetIndexer.ts";

// The usage route encodes with toCodecJson, which writes absent optionals as null.
const decodeUsageReading = Schema.decodeUnknownEffect(Schema.toCodecJson(FleetUsageReading));
const decodeFeedPayload = Schema.decodeUnknownEffect(FleetFeedPayload);
const decodeSearchResult = Schema.decodeUnknownEffect(Schema.toCodecJson(FleetSearchResult));
const decodeReposResult = Schema.decodeUnknownEffect(Schema.toCodecJson(FleetListReposResult));
const isFleetError = Schema.is(FleetError);
const nowIsoEffect = Effect.map(DateTime.now, DateTime.formatIso);

const encodePoke = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ sha: Schema.NullOr(Schema.String) })),
);
const encodeFeedCursor = Schema.encodeSync(Schema.fromJsonString(Schema.NullOr(FleetFeedCursor)));

const PEER_FETCH_TIMEOUT_MS = 10_000;
const PEER_FETCH_TIMEOUT = Duration.millis(PEER_FETCH_TIMEOUT_MS);
const HOST_QUERY_TIMEOUT_MS = 5_000;
const HOST_QUERY_TIMEOUT = Duration.millis(HOST_QUERY_TIMEOUT_MS);
const HOST_BACKOFF_MS = 30_000;
const MAX_PAGES_PER_CYCLE = 20;

/** A failed pull: a reason, or a Mac too old for read-only feeds. */
type PullError = string | FleetProfileService.FeedPurposeUnsupported;

/**
 * Hits from the search host and from this Mac, taken in turn so neither crowds the other out.
 * This Mac's own rows come only from its own index, which keeps what the host's capped mirror
 * may have evicted.
 */
function mergeSearchMatches(
  local: ReadonlyArray<FleetSearchMatch>,
  host: ReadonlyArray<FleetSearchMatch>,
  localEnvironmentId: EnvironmentId,
  limit: number,
): ReadonlyArray<FleetSearchMatch> {
  const remote = host.filter((match) => match.environmentId !== localEnvironmentId);
  const seen = new Set<string>();
  const merged: FleetSearchMatch[] = [];
  for (let index = 0; merged.length < limit; index++) {
    const next = [local[index], remote[index]];
    if (next.every((match) => match === undefined)) break;
    for (const match of next) {
      if (match === undefined || merged.length >= limit) continue;
      const key = `${match.environmentId}:${match.threadId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(match);
    }
  }
  return merged;
}

/** The host's fleet-wide catalog with this Mac's own entries and presence laid over it. */
function mergeRepoCatalogs(
  local: ReadonlyArray<FleetRepoEntry>,
  host: ReadonlyArray<FleetRepoEntry>,
  localEnvironmentId: EnvironmentId,
): ReadonlyArray<FleetRepoEntry> {
  const byRepository = new Map<string, FleetRepoEntry>(
    host.map((entry) => {
      const repository = normalizeRepoIdentifier(entry.repository) ?? entry.repository;
      return [
        repository,
        {
          ...entry,
          repository,
          presentOn: entry.presentOn.filter(
            (presence) => presence.environmentId !== localEnvironmentId,
          ),
        },
      ];
    }),
  );
  for (const entry of local) {
    const hosted = byRepository.get(entry.repository);
    if (!hosted) {
      byRepository.set(entry.repository, entry);
      continue;
    }
    const localMacs = new Set(entry.presentOn.map((presence) => presence.environmentId));
    byRepository.set(entry.repository, {
      ...entry,
      remoteUrl: entry.remoteUrl ?? hosted.remoteUrl,
      defaultBranch: entry.defaultBranch ?? hosted.defaultBranch,
      dir: entry.dir ?? hosted.dir,
      path: entry.path ?? hosted.path,
      skip: entry.skip || hosted.skip,
      presentOn: [
        ...entry.presentOn,
        ...hosted.presentOn.filter((presence) => !localMacs.has(presence.environmentId)),
      ],
    });
  }
  return [...byRepository.values()].sort((a, b) => a.repository.localeCompare(b.repository));
}

export interface FleetServiceShape {
  readonly notifySettings: (input: {
    readonly peer: VeloPublishedEnvironment;
    readonly sha: string | null;
  }) => Effect.Effect<void>;
  readonly readPeerUsage: (
    peer: VeloPublishedEnvironment,
  ) => Effect.Effect<FleetUsageReading, FleetError>;
  /** Searches the fleet, asking the search host too when this Mac is not it. */
  readonly search: (input: FleetSearchInput) => Effect.Effect<FleetSearchResult, FleetError>;
  /** Searches only this Mac's index; what another Mac reads over HTTP. */
  readonly searchLocalIndex: (
    input: FleetSearchInput,
  ) => Effect.Effect<FleetSearchResult, FleetError>;
  readonly status: () => Effect.Effect<FleetStatusResult, FleetError>;
  readonly updateConfig: (patch: FleetConfigPatch) => Effect.Effect<FleetConfig, FleetError>;
  readonly syncNow: () => Effect.Effect<FleetSyncNowResult, FleetError>;
  readonly getLocalFeed: (input: FleetFeedQuery) => Effect.Effect<FleetFeedPayload, FleetError>;
  /** The Fleet Repo Catalog, merged with the search host's when this Mac is not it. */
  readonly listRepos: () => Effect.Effect<FleetListReposResult, FleetError>;
  /** Only this Mac's catalog; what another Mac reads over HTTP. */
  readonly listLocalRepos: () => Effect.Effect<FleetListReposResult, FleetError>;
  readonly upsertRepo: (
    input: FleetUpsertRepoInput,
  ) => Effect.Effect<FleetListReposResult, FleetError>;
  readonly importReposJson: (
    input: FleetImportReposJsonInput,
  ) => Effect.Effect<FleetImportReposJsonResult, FleetError>;
  readonly ensureRepo: (
    input: FleetEnsureRepoInput,
  ) => Effect.Effect<FleetEnsureRepoResult, FleetError>;
  readonly previewCloneDestination: (
    input: FleetPreviewCloneInput,
  ) => Effect.Effect<FleetPreviewCloneResult, FleetError>;
}

export class FleetService extends Context.Service<FleetService, FleetServiceShape>()(
  "t3/velo/fleet/FleetService",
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

export function shortenHomeDir(resolvedPath: string): string {
  const home = NodePath.resolve(NodeOS.homedir());
  if (resolvedPath === home) return "~";
  const prefix = home.endsWith(NodePath.sep) ? home : `${home}${NodePath.sep}`;
  if (resolvedPath.startsWith(prefix)) {
    return `~/${resolvedPath.slice(prefix.length)}`;
  }
  return resolvedPath;
}

export function resolveCloneDestination(input: {
  readonly repository: string;
  readonly remoteUrl?: string | null;
  readonly ghqCloneLayout?: boolean;
  readonly explicitDestinationPath?: string;
  readonly catalogDir?: string | null;
  readonly catalogPath?: string | null;
  readonly config: FleetConfig;
  readonly addProjectBaseDirectory?: string;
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
  const ghqSubpath =
    input.ghqCloneLayout === true && !override?.dir && !input.catalogDir
      ? cloneUrlRepositoryPath(input.remoteUrl ?? defaultRemoteUrlForRepo(input.repository))
      : null;
  const dirName = override?.dir ?? input.catalogDir ?? ghqSubpath ?? repoName;
  const base = input.addProjectBaseDirectory?.trim() || defaultCloneRoot();
  const anchored = NodePath.isAbsolute(base) || base.startsWith("~") || base.startsWith(".");
  const root = expandHomeDir(input.config.defaultCloneRoot || (anchored ? base : `~/${base}`));
  return NodePath.resolve(NodePath.join(root, dirName));
}

export interface FleetServiceOptions {
  /** Override SQLite path (useful in tests, e.g. `:memory:` or temp path). */
  readonly dbPath?: string;
  /** Disable background timer fiber (useful in deterministic unit/integration tests). */
  readonly startBackgroundLoop?: boolean;
  /** Optional custom fetch implementation for peer feed pulls. */
  readonly fetchFn?: typeof fetch;
  /** Override the inferred default clone root in tests or an embedding host. */
  readonly defaultCloneRoot?: string;
}

export const make = Effect.fn("FleetService.make")(function* (options: FleetServiceOptions = {}) {
  const record = yield* FleetDiagnostics.recorder;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverEnv = yield* ServerEnvironment.ServerEnvironment;
  const profileOption = yield* Effect.serviceOption(FleetProfileService.FleetProfileService);
  const peerLinksOption = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const projectService = yield* ProjectService.ProjectService;
  const startProjectClone = yield* ProjectCloneStart.makeStart;
  const cloneTracker = yield* ProjectCloneTracker.ProjectCloneTracker;
  const settings = yield* ServerSettings.ServerSettingsService;
  const repoResolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const sql = yield* SqlClient.SqlClient;

  const dbPath =
    options.dbPath ?? NodePath.join(NodePath.dirname(serverConfig.dbPath), "fleet-index.sqlite");
  const db = new FleetIndexDb(dbPath, {
    defaultCloneRoot: options.defaultCloneRoot ?? defaultCloneRoot(),
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));

  const fetchImpl = options.fetchFn ?? globalThis.fetch;

  const getLocalIdentity = serverEnv.getDescriptor.pipe(
    Effect.map((desc) => ({
      environmentId: desc.environmentId,
      label: desc.label || "This machine",
    })),
  );

  const indexLock = yield* Semaphore.make(1);
  const syncLock = yield* Semaphore.make(1);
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
  }, indexLock.withPermits(1));

  // Feed tokens are per Mac and live in memory; a restart of either side mints a new one.
  const feedTokens = new Map<string, string>();
  const mintLocks = new Map<string, Semaphore.Semaphore>();
  let credentialGeneration: number | undefined;
  const workingBaseUrls = new Map<string, string>();

  const hostBackoff = new Map<string, { readonly untilMs: number; readonly error: string }>();
  const reconcileView = (view: FleetProfileService.FleetSearchHostView) => {
    if (view.generation !== credentialGeneration || view.departed) {
      feedTokens.clear();
      mintLocks.clear();
      workingBaseUrls.clear();
      hostBackoff.clear();
      credentialGeneration = view.generation;
    }
    const members = new Set<string>(view.environments.map((entry) => entry.environmentId));
    if (view.fleetKnown) {
      for (const cache of [feedTokens, mintLocks, workingBaseUrls, hostBackoff]) {
        for (const id of cache.keys()) if (!members.has(id)) cache.delete(id);
      }
    }
    if (
      view.departed ||
      (view.searchHostKnown && view.searchHost?.environmentId !== view.localEnvironmentId)
    ) {
      db.dropMirroredPeers();
    } else if (view.fleetKnown) {
      for (const id of db.listMirroredPeerIds()) if (!members.has(id)) db.dropPeer(id);
    }
  };
  const reconcileMembership = Option.isSome(profileOption)
    ? profileOption.value.searchHostView.pipe(Effect.map(reconcileView))
    : Effect.void;

  /** Never follow a redirect with a bearer. A settings hint has no response payload. */
  const requestWithBearer = (
    url: URL,
    token: string,
    timeout: Duration.Duration,
    poke?: { sha: string | null },
  ) =>
    Effect.suspend(() => {
      let status: number | undefined;
      let redirected = false;
      return Effect.tryPromise({
        try: async (signal) => {
          const method = poke ? "POST" : "GET";
          const send = (targetUrl: URL) =>
            fetchImpl(targetUrl.toString(), {
              method,
              headers: {
                Authorization: `Bearer ${token}`,
                Accept: "application/json",
                ...(poke ? { "Content-Type": "application/json" } : {}),
              },
              ...(poke ? { body: encodePoke(poke) } : {}),
              redirect: "manual",
              signal,
            });
          let res = await send(url);
          if (isLegacyApiFallbackResponse(res, method)) {
            const legacyPath = legacyApiRoute(url.pathname);
            if (legacyPath !== url.pathname) {
              await res.body?.cancel().catch(() => {});
              const fallbackUrl = new URL(url.toString());
              fallbackUrl.pathname = legacyPath;
              res = await send(fallbackUrl);
            }
          }
          status = res.status;
          if (isRedirectResponse(res)) {
            redirected = true;
            throw new Error(`${url.origin} redirected a fleet request; it was not followed`);
          }
          if (res.status === 401 || res.status === 403) return { unauthorized: true as const };
          if (!res.ok) throw new Error(`HTTP ${res.status} from ${url.origin}`);
          return {
            unauthorized: false as const,
            body: poke ? null : ((await res.json()) as unknown),
          };
        },
        catch: (cause) => (cause instanceof Error ? cause.message : `${url.origin} did not answer`),
      }).pipe(
        Effect.timeoutOption(timeout),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(`Timed out reaching ${url.origin}`),
            onSome: Effect.succeed,
          }),
        ),
        Effect.tapError(() =>
          record({
            stage: "feed-request",
            result: redirected ? "redirect" : "error",
            ...(status !== undefined ? { status } : {}),
          }),
        ),
      );
    });

  /** Fails unless `baseUrl` answers as `environmentId`, so a reassigned address gets no token. */
  const verifyAnswersAs = (baseUrl: string, environmentId: EnvironmentId, timeoutMs: number) =>
    Effect.tryPromise({
      try: () => probeEnvironmentIdentity(baseUrl, fetchImpl, timeoutMs),
      catch: (cause) =>
        cause instanceof Error ? cause.message : `${new URL(baseUrl).origin} did not answer`,
    }).pipe(
      Effect.flatMap((answeredAs) =>
        answeredAs === environmentId
          ? Effect.void
          : Effect.fail(`${new URL(baseUrl).origin} now answers as another Mac`),
      ),
    );

  /**
   * Where to reach a Mac without sending credentials in the clear: https, Tailscale or this
   * machine. A published LAN address is plain http and may since belong to another device.
   */
  const credentialSafeBaseUrls = Effect.fn("FleetService.credentialSafeBaseUrls")(function* (
    environment: VeloPublishedEnvironment,
  ) {
    const published = sortPublishedEndpoints(environment.endpoints).map((endpoint) => endpoint.url);
    // A remembered address the Mac no longer publishes is never probed again.
    const remembered = workingBaseUrls.get(environment.environmentId);
    if (remembered !== undefined && !published.includes(remembered)) {
      workingBaseUrls.delete(environment.environmentId);
    }
    const urls = [
      ...new Set([
        ...(remembered !== undefined && published.includes(remembered) ? [remembered] : []),
        ...published,
      ]),
    ].filter(carriesLinkCredentials);
    if (urls.length > 0) return urls;
    return yield* Effect.fail(
      environment.endpoints.length === 0
        ? "This Mac publishes no address"
        : "This Mac publishes only plain-http LAN addresses; connect it over Tailscale or a tunnel",
    );
  });

  const withFeedToken = Effect.fn("FleetService.withFeedToken")(function* (
    profile: FleetProfileService.FleetProfileServiceShape,
    environmentId: EnvironmentId,
    baseUrl: string,
    attempt: { reminted: boolean; loggedCache?: boolean },
    request: (token: string) => ReturnType<typeof requestWithBearer>,
  ) {
    const initial = yield* profile.searchHostView;
    if (initial.generation !== credentialGeneration || initial.departed) reconcileView(initial);
    const stillMember = () =>
      !initial.departed &&
      (initial.isCurrent?.() ?? true) &&
      initial.environments.some(
        (peer) =>
          peer.environmentId === environmentId &&
          peer.endpoints.some((endpoint) => endpoint.url === baseUrl),
      );
    if (!stillMember()) return yield* Effect.fail("Fleet destination changed");
    const lock = mintLocks.get(environmentId) ?? Semaphore.makeUnsafe(1);
    mintLocks.set(environmentId, lock);
    const acquire = lock.withPermits(1)(
      Effect.gen(function* () {
        if (!stillMember()) return yield* Effect.fail("Fleet membership changed");
        const cached = feedTokens.get(environmentId);
        if (cached !== undefined) {
          if (!attempt.loggedCache) {
            attempt.loggedCache = true;
            yield* record({ stage: "feed-token", result: "cached" });
          }
          return cached;
        }
        if (attempt.reminted) return yield* Effect.fail("The Mac refused the feed credential");
        const issued = yield* profile
          .mintFeedCredential({ targetBaseUrl: baseUrl, expectedEnvironmentId: environmentId })
          .pipe(
            Effect.mapError((error): PullError =>
              error._tag === "FeedPurposeUnsupported" ? error : error.message,
            ),
            Effect.tapError(() => record({ stage: "feed-token", result: "error" })),
          );
        attempt.reminted = true;
        if (!stillMember()) return yield* Effect.fail("Fleet membership changed");
        feedTokens.set(environmentId, issued.pairingCode);
        yield* record({ stage: "feed-token", result: "ok" });
        return issued.pairingCode;
      }),
    );
    for (let pass = 0; pass < 2; pass++) {
      const token = yield* acquire;
      if (!stillMember()) return yield* Effect.fail("Fleet membership changed");
      const response = yield* request(token);
      if (!stillMember()) return yield* Effect.fail("Fleet membership changed");
      if (!response.unauthorized) return response.body;
      if (feedTokens.get(environmentId) === token) feedTokens.delete(environmentId);
      yield* record({ stage: "feed-token", result: "rejected" });
      if (attempt.reminted) break;
    }
    return yield* Effect.fail<PullError>("The Mac refused the feed credential");
  });

  const notifySettings: FleetServiceShape["notifySettings"] = Effect.fn(
    "FleetService.notifySettings",
  )(
    function* ({ peer, sha }: { peer: VeloPublishedEnvironment; sha: string | null }) {
      if (Option.isNone(profileOption)) return;
      const profile = profileOption.value;
      const urls = yield* credentialSafeBaseUrls(peer);
      const attempt = { reminted: false };
      for (const [index, baseUrl] of urls.entries()) {
        const result = yield* verifyAnswersAs(baseUrl, peer.environmentId, 2_000).pipe(
          Effect.andThen(
            withFeedToken(profile, peer.environmentId, baseUrl, attempt, (token) =>
              requestWithBearer(
                new URL(VELO_FLEET_SETTINGS_POKE_ROUTE, baseUrl),
                token,
                Duration.seconds(4),
                { sha },
              ),
            ),
          ),
          Effect.timeout("4 seconds"),
          Effect.result,
        );
        if (Result.isSuccess(result)) {
          workingBaseUrls.set(peer.environmentId, baseUrl);
          yield* record({ stage: "settings-poke", result: "ok", attempt: index + 1 });
          return;
        }
        if (workingBaseUrls.get(peer.environmentId) === baseUrl)
          workingBaseUrls.delete(peer.environmentId);
        yield* record({
          stage: "settings-poke",
          result: index + 1 < urls.length ? "fallback" : "error",
          attempt: index + 1,
        });
      }
    },
    Effect.timeout("10 seconds"),
    Effect.catch(() => record({ stage: "settings-poke", result: "skipped" })),
  );

  const pullPages = Effect.fn("FleetService.pullPages")(function* (
    peer: VeloPublishedEnvironment,
    baseUrl: string,
    fetchPage: (url: URL) => Effect.Effect<unknown, PullError>,
  ) {
    for (let page = 0; page < MAX_PAGES_PER_CYCLE; page++) {
      const feedUrl = new URL(VELO_FLEET_FEED_ROUTE, baseUrl);
      const cursor = db.getPeerCursor(peer.environmentId);
      if (cursor) feedUrl.searchParams.set("since", cursor);
      const cursors = db.getPeerFeedCursors(peer.environmentId);
      for (const key of ["threadCursor", "itemCursor"] as const) {
        if (cursors[key] !== undefined)
          feedUrl.searchParams.set(key, encodeFeedCursor(cursors[key]));
      }
      const body = yield* fetchPage(feedUrl);
      const decoded = yield* decodeFeedPayload(body).pipe(
        Effect.mapError((): PullError => "Peer returned incompatible fleet feed payload"),
      );
      if (decoded.environmentId !== peer.environmentId) {
        return yield* Effect.fail<PullError>("Peer returned mismatched environment identity");
      }
      const syncedAt = yield* nowIsoEffect;
      if (!db.ingestPeerPage({ ...decoded, label: peer.label || decoded.label }, syncedAt)) break;
    }
  });

  const pullPeerFrom = Effect.fn("FleetService.pullPeerFrom")(function* (
    profile: FleetProfileService.FleetProfileServiceShape,
    peer: VeloPublishedEnvironment,
    baseUrl: string,
  ) {
    yield* verifyAnswersAs(baseUrl, peer.environmentId, PEER_FETCH_TIMEOUT_MS);
    const attempt = { reminted: false };
    yield* pullPages(peer, baseUrl, (url) =>
      withFeedToken(profile, peer.environmentId, baseUrl, attempt, (token) =>
        requestWithBearer(url, token, PEER_FETCH_TIMEOUT),
      ),
    );
  });

  /** A Mac from before read-only feeds still answers a peer link made by hand to it. */
  const pullViaPeerLink = Effect.fn("FleetService.pullViaPeerLink")(function* (
    peer: VeloPublishedEnvironment,
  ) {
    if (Option.isNone(peerLinksOption)) {
      return yield* Effect.fail(FleetProfileService.FEED_PURPOSE_UNSUPPORTED_MESSAGE);
    }
    const resolved = yield* peerLinksOption.value
      .resolve(peer.environmentId)
      .pipe(Effect.mapError(() => FleetProfileService.FEED_PURPOSE_UNSUPPORTED_MESSAGE));
    yield* pullPages(peer, resolved.url, (url) =>
      requestWithBearer(url, resolved.token, PEER_FETCH_TIMEOUT).pipe(
        Effect.flatMap((response) =>
          response.unauthorized
            ? Effect.fail("The Mac refused this Mac's peer link; link it again")
            : Effect.succeed(response.body),
        ),
      ),
    ).pipe(Effect.mapError((error) => (typeof error === "string" ? error : error.message)));
    return resolved.url;
  });

  const pullPeer = Effect.fn("FleetService.pullPeer")(function* (
    profile: FleetProfileService.FleetProfileServiceShape,
    peer: VeloPublishedEnvironment,
  ) {
    const baseUrls = yield* credentialSafeBaseUrls(peer);
    let lastError = "Peer unreachable";
    for (const baseUrl of baseUrls) {
      const result = yield* pullPeerFrom(profile, peer, baseUrl).pipe(Effect.result);
      if (Result.isSuccess(result)) {
        workingBaseUrls.set(peer.environmentId, baseUrl);
        return;
      }
      if (typeof result.failure !== "string") {
        yield* pullViaPeerLink(peer);
        return;
      }
      lastError = result.failure;
      if (workingBaseUrls.get(peer.environmentId) === baseUrl) {
        workingBaseUrls.delete(peer.environmentId);
      }
    }
    return yield* Effect.fail(lastError);
  });

  const readPeerUsage = Effect.fn("FleetService.readPeerUsage")(
    function* (peer: VeloPublishedEnvironment) {
      if (Option.isNone(profileOption)) return yield* Effect.fail("Fleet profile unavailable");
      const profile = profileOption.value;
      const urls = yield* credentialSafeBaseUrls({
        ...peer,
        endpoints: peer.endpoints.filter(
          (endpoint) =>
            endpoint.kind === "cloudflare" &&
            URL.canParse(endpoint.url) &&
            new URL(endpoint.url).protocol === "https:",
        ),
      });
      let lastError = "Mac unreachable";
      for (const baseUrl of urls) {
        const result = yield* Effect.gen(function* () {
          yield* verifyAnswersAs(baseUrl, peer.environmentId, PEER_FETCH_TIMEOUT_MS);
          const url = new URL(VELO_FLEET_USAGE_ROUTE, baseUrl);
          url.searchParams.set("maxAge", "300000");
          const body = yield* withFeedToken(
            profile,
            peer.environmentId,
            baseUrl,
            { reminted: false },
            (token) => requestWithBearer(url, token, Duration.seconds(30)),
          );
          const reading = yield* decodeUsageReading(body).pipe(
            Effect.mapError(() => "Incompatible usage reading"),
          );
          if (reading.environmentId !== peer.environmentId)
            return yield* Effect.fail("Mismatched usage identity");
          workingBaseUrls.set(peer.environmentId, baseUrl);
          return reading;
        }).pipe(Effect.result);
        if (Result.isSuccess(result)) return result.success;
        lastError = typeof result.failure === "string" ? result.failure : result.failure.message;
      }
      return yield* Effect.fail(lastError);
    },
    Effect.timeout("40 seconds"),
    Effect.mapError(
      (cause) => new FleetError({ message: "Could not read this Mac's usage.", cause }),
    ),
  );

  const syncPeersNow = Effect.fn("FleetService.syncPeersNow")(function* () {
    const config = db.getConfig();
    if (Option.isNone(profileOption)) return { syncedPeers: 0, failedPeers: 0 };
    const profile = profileOption.value;
    const view = yield* profile.searchHostView;
    reconcileView(view);
    if (view.departed || view.searchHost?.environmentId !== view.localEnvironmentId) {
      return { syncedPeers: 0, failedPeers: 0 };
    }
    const peers = view.environments.filter(
      (peer) => peer.environmentId !== view.localEnvironmentId,
    );
    const started = yield* Clock.currentTimeMillis;
    const results = yield* Effect.forEach(
      peers,
      (peer) =>
        pullPeer(profile, peer).pipe(
          Effect.result,
          Effect.map((result) => {
            if (Result.isFailure(result))
              db.markPeerUnreachable(peer.environmentId, peer.label, result.failure);
            return Result.isSuccess(result);
          }),
        ),
      { concurrency: 2 },
    );
    yield* reconcileMembership;
    const syncedPeers = results.filter(Boolean).length;
    const failedPeers = results.length - syncedPeers;
    db.enforceDiskBudget(config.maxMirrorBytes);
    if (peers.length > 0)
      yield* record({
        stage: "mirror",
        result: failedPeers ? "error" : "ok",
        peers: peers.length,
        failed: failedPeers,
        elapsedMs: (yield* Clock.currentTimeMillis) - started,
      });
    return { syncedPeers, failedPeers };
  }, syncLock.withPermits(1));

  /** Asks the search host when this Mac is not it, over the same checks as a feed pull. */
  const askSearchHost = Effect.fn("FleetService.askSearchHost")(function* (
    route: string,
    params: URLSearchParams,
  ) {
    if (Option.isNone(profileOption)) return null;
    const profile = profileOption.value;
    const view = yield* profile.searchHostView;
    const hostId = view.searchHost?.environmentId;
    if (view.departed || !hostId || hostId === view.localEnvironmentId) return null;
    const environment = view.environments.find((entry) => entry.environmentId === hostId);
    const reach = {
      environmentId: hostId,
      label: environment?.label || view.searchHost?.label || hostId,
    };
    const unreachable = (error: string) => ({
      reach: { ...reach, reachable: false, error },
      includes: () => false,
      body: null,
    });

    const now = yield* Clock.currentTimeMillis;
    const backoff = hostBackoff.get(hostId);
    if (backoff && backoff.untilMs > now) return unreachable(backoff.error);

    const asked = yield* Effect.gen(function* () {
      if (!environment) {
        return yield* Effect.fail("The search host has not published an address yet");
      }
      const baseUrls = yield* credentialSafeBaseUrls(environment);
      let lastError = "The search host did not answer";
      for (const [index, baseUrl] of baseUrls.entries()) {
        const url = new URL(route, baseUrl);
        url.search = params.toString();
        const remaining = HOST_QUERY_TIMEOUT_MS - ((yield* Clock.currentTimeMillis) - now);
        const routeBudget = Math.max(1, Math.floor(remaining / (baseUrls.length - index)));
        const result = yield* verifyAnswersAs(baseUrl, hostId, routeBudget).pipe(
          Effect.andThen(
            withFeedToken(profile, hostId, baseUrl, { reminted: false }, (token) =>
              requestWithBearer(url, token, HOST_QUERY_TIMEOUT),
            ),
          ),
          Effect.timeoutOrElse({
            duration: Duration.millis(routeBudget),
            orElse: () => Effect.fail("Search host timed out"),
          }),
          Effect.result,
        );
        if (Result.isSuccess(result)) {
          workingBaseUrls.set(hostId, baseUrl);
          return result.success;
        }
        if (typeof result.failure !== "string") return yield* Effect.fail(result.failure.message);
        lastError = result.failure;
        if (workingBaseUrls.get(hostId) === baseUrl) workingBaseUrls.delete(hostId);
        if (index + 1 < baseUrls.length)
          yield* record({ stage: "search", result: "fallback", attempt: index + 1 });
      }
      return yield* Effect.fail(lastError);
    }).pipe(
      Effect.timeoutOrElse({
        duration: HOST_QUERY_TIMEOUT,
        orElse: () => Effect.fail("Search host timed out"),
      }),
      Effect.result,
    );

    if (Result.isFailure(asked)) {
      yield* record({
        stage: "search",
        result: asked.failure === "Search host timed out" ? "timeout" : "error",
      });
      hostBackoff.set(hostId, { untilMs: now + HOST_BACKOFF_MS, error: asked.failure });
      return unreachable(asked.failure);
    }
    hostBackoff.delete(hostId);
    const latest = yield* profile.searchHostView;
    if (
      latest.departed ||
      latest.generation !== view.generation ||
      latest.searchHost?.environmentId !== hostId
    )
      return null;
    const members = new Set(latest.environments.map((peer) => peer.environmentId));
    const includes = (id: EnvironmentId) => !latest.fleetKnown || members.has(id);
    if (!includes(hostId)) return null;
    return { reach: { ...reach, reachable: true, error: null }, body: asked.success, includes };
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

  const searchLocalIndex: FleetServiceShape["searchLocalIndex"] = Effect.fn(
    "FleetService.searchLocalIndex",
  )(function* (input: FleetSearchInput) {
    const { environmentId } = yield* getLocalIdentity;
    if (!db.hasIndexedPeer(environmentId)) {
      yield* indexLocalNow().pipe(Effect.ignore);
    }
    yield* reconcileMembership;
    return {
      matches: db.search(input, environmentId),
      indexUpdatedAt: db.getIndexUpdatedAt(),
      mirrorReachAt: db.getMirrorReachAt(input.environmentId),
    };
  });

  const search: FleetServiceShape["search"] = Effect.fn("FleetService.search")(function* (
    input: FleetSearchInput,
  ) {
    const local = yield* searchLocalIndex(input);
    const { environmentId } = yield* getLocalIdentity;
    // A blank query would only earn a 400 from the host and back it off for every later search.
    if (input.environmentId === environmentId || !input.query.trim()) return local;
    const params = new URLSearchParams({ query: input.query });
    if (input.limit !== undefined) params.set("limit", String(input.limit));
    if (input.environmentId !== undefined) params.set("environmentId", input.environmentId);
    if (input.includeArchived !== undefined) {
      params.set("includeArchived", String(input.includeArchived));
    }
    const asked = yield* askSearchHost(VELO_FLEET_SEARCH_ROUTE, params);
    if (asked === null) return local;
    const hosted =
      asked.body === null ? null : yield* decodeSearchResult(asked.body).pipe(Effect.option);
    if (hosted !== null && Option.isNone(hosted)) {
      return {
        ...local,
        searchHost: {
          ...asked.reach,
          reachable: false,
          error: "The search host answered in a format this Mac does not understand",
        },
      };
    }
    return {
      matches:
        hosted === null
          ? local.matches
          : mergeSearchMatches(
              local.matches,
              hosted.value.matches.filter((match) => asked.includes(match.environmentId)),
              environmentId,
              Math.max(1, Math.min(input.limit ?? 30, 100)),
            ),
      indexUpdatedAt:
        hosted !== null &&
        Date.parse(hosted.value.indexUpdatedAt) > Date.parse(local.indexUpdatedAt)
          ? hosted.value.indexUpdatedAt
          : local.indexUpdatedAt,
      mirrorReachAt: hosted === null ? null : (hosted.value.mirrorReachAt ?? null),
      searchHost: asked.reach,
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
    yield* reconcileMembership;
    const indexed = db.getStatus(environmentId, label);
    return {
      ...indexed,
      config: { ...indexed.config, defaultCloneRoot: yield* cloneRoot() },
      searchHost,
      isSearchHost: searchHost?.environmentId === environmentId,
    };
  });

  const updateConfig: FleetServiceShape["updateConfig"] = Effect.fn("FleetService.updateConfig")(
    function* (patch: FleetConfigPatch) {
      const result = yield* Effect.try({
        try: () => {
          const next = db.updateConfig(patch);
          db.enforceDiskBudget(next.maxMirrorBytes);
          return next;
        },
        catch: (cause) => new FleetError({ message: "Failed to update fleet config.", cause }),
      });
      return { ...result, defaultCloneRoot: yield* cloneRoot() };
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

  const cloneRoot = Effect.fn("FleetService.cloneRoot")(function* () {
    const configured = db.cloneRootOverride();
    if (configured) return configured;
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(
        (cause) => new FleetError({ message: "Failed to read the Add project folder.", cause }),
      ),
    );
    const base =
      current.addProjectBaseDirectory.trim() || (options.defaultCloneRoot ?? defaultCloneRoot());
    return NodePath.isAbsolute(base) || base.startsWith("~") || base.startsWith(".")
      ? base
      : `~/${base}`;
  });

  const listLocalRepos: FleetServiceShape["listLocalRepos"] = Effect.fn(
    "FleetService.listLocalRepos",
  )(function* () {
    const { environmentId } = yield* getLocalIdentity;
    if (!db.hasIndexedPeer(environmentId)) {
      yield* indexLocalNow().pipe(Effect.ignore);
    }
    yield* reconcileMembership;
    return {
      defaultCloneRoot: yield* cloneRoot(),
      repos: db.listRepos(),
      machines: db.listMachines(),
    };
  });

  const listRepos: FleetServiceShape["listRepos"] = Effect.fn("FleetService.listRepos")(
    function* () {
      const local = yield* listLocalRepos();
      const asked = yield* askSearchHost(VELO_FLEET_REPOS_ROUTE, new URLSearchParams());
      if (asked === null) return local;
      const hosted =
        asked.body === null ? null : yield* decodeReposResult(asked.body).pipe(Effect.option);
      if (hosted === null || Option.isNone(hosted)) {
        return {
          ...local,
          searchHost:
            hosted === null
              ? asked.reach
              : {
                  ...asked.reach,
                  reachable: false,
                  error: "The search host answered in a format this Mac does not understand",
                },
        };
      }
      const { environmentId } = yield* getLocalIdentity;
      return {
        defaultCloneRoot: local.defaultCloneRoot,
        repos: mergeRepoCatalogs(
          local.repos,
          hosted.value.repos.flatMap((repo) => {
            const presentOn = repo.presentOn.filter(
              (presence) =>
                presence.environmentId !== environmentId && asked.includes(presence.environmentId),
            );
            return presentOn.length || !repo.presentOn.length ? [{ ...repo, presentOn }] : [];
          }),
          environmentId,
        ),
        machines: [
          ...new Map(
            [
              ...(hosted.value.machines ?? []).filter((machine) =>
                asked.includes(machine.environmentId),
              ),
              ...(local.machines ?? []),
            ].map((machine) => [machine.environmentId, machine]),
          ).values(),
        ],
        searchHost: asked.reach,
      };
    },
  );

  const upsertRepo: FleetServiceShape["upsertRepo"] = Effect.fn("FleetService.upsertRepo")(
    function* (input: FleetUpsertRepoInput) {
      const nowIso = yield* nowIsoEffect;
      yield* Effect.try({
        try: () => db.upsertCatalogRepo(input, nowIso),
        catch: (cause) =>
          isFleetError(cause)
            ? cause
            : new FleetError({
                message: cause instanceof Error ? cause.message : "Failed to save catalog repo.",
                cause,
              }),
      });
      return yield* listLocalRepos();
    },
  );

  const importReposJson: FleetServiceShape["importReposJson"] = Effect.fn(
    "FleetService.importReposJson",
  )(function* (input: FleetImportReposJsonInput) {
    const nowIso = yield* nowIsoEffect;
    const result = yield* Effect.try({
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
    return { ...result, defaultCloneRoot: yield* cloneRoot() };
  });

  const waitForClone = Effect.fn("FleetService.waitForClone")(function* (projectId: ProjectId) {
    const snapshot = yield* cloneTracker.stream.pipe(
      Stream.map((snapshots) => snapshots.find((snapshot) => snapshot.projectId === projectId)),
      Stream.filter((snapshot) => snapshot?.phase !== "running"),
      Stream.runHead,
    );
    if (Option.isNone(snapshot) || snapshot.value?.phase !== "done") {
      return yield* new FleetError({
        message:
          (Option.isSome(snapshot) ? snapshot.value?.error : null) ||
          (Option.isSome(snapshot) && snapshot.value?.phase === "cancelled"
            ? "The repository clone was cancelled."
            : "The repository clone failed."),
      });
    }
  });

  // Retry and project removal discard only the clone's destination (a moved project may no
  // longer point there). A .git in it may be a hand-made or failed checkout; never discard it.
  // A clone named .git (any case, on macOS) turns its parent into a repository whose config runs
  // commands.
  const dotGitError = (folder: string) =>
    NodePath.basename(folder).toLowerCase() === ".git"
      ? new FleetError({ message: "A clone can't go into a folder named .git." })
      : undefined;
  const gitFolder = (destinationPath: string) =>
    NodeFS.existsSync(NodePath.join(destinationPath, ".git")) ? destinationPath : undefined;
  const sameFolder = (a: string, b: string) => NodePath.resolve(a) === NodePath.resolve(b);
  const occupiedError = (folder: string, gitError: string | null | undefined) =>
    new FleetError({
      message: `An earlier clone did not finish, and ${folder} now holds a Git repository. Retrying the clone or removing that project deletes the folder, so move the checkout somewhere else first and add it as a project from there.${gitError ? ` Git said: ${gitError}` : ""}`,
    });

  const isBrokenPartialCloneSync = (folder: string): boolean => {
    try {
      const entries = NodeFS.readdirSync(folder);
      return entries.includes(".git") && entries.length <= 1;
    } catch {
      return false;
    }
  };

  const previewCloneDestination: FleetServiceShape["previewCloneDestination"] = Effect.fn(
    "FleetService.previewCloneDestination",
  )(function* (input: FleetPreviewCloneInput) {
    const normalized = normalizeRepoIdentifier(input.repository);
    if (!normalized) {
      return yield* new FleetError({
        message: `Invalid repository "${input.repository}". Expected "owner/repo" or a git remote URL.`,
      });
    }
    const config = db.getConfig();
    const catalogEntry = db.listRepos().find((r) => r.repository === normalized);
    const currentSettings = yield* settings.getSettings.pipe(
      Effect.mapError(
        (cause) => new FleetError({ message: "Failed to read server settings.", cause }),
      ),
    );
    const destinationPath = resolveCloneDestination({
      repository: normalized,
      remoteUrl: input.remoteUrl ?? catalogEntry?.remoteUrl ?? null,
      ghqCloneLayout: currentSettings.ghqCloneLayout,
      catalogDir: catalogEntry?.dir ?? null,
      catalogPath: catalogEntry?.path ?? null,
      config: { ...config, defaultCloneRoot: yield* cloneRoot() },
    });
    const existingProjects = yield* projectStore.list().pipe(Effect.orElseSucceed(() => []));
    let runningClonePath: string | undefined;
    let retryClonePath: string | undefined;
    const archivedMatches: Array<{
      readonly projectId: ProjectId;
      readonly workspaceRoot: string;
      readonly usable: boolean;
    }> = [];
    for (const project of existingProjects) {
      const tracked = yield* cloneTracker.get(project.projectId);
      if (
        tracked !== null &&
        tracked.phase !== "done" &&
        normalizeRepoIdentifier(tracked.remoteUrl) === normalized &&
        sameFolder(tracked.destinationPath, project.workspaceRoot)
      ) {
        if (tracked.phase === "running") {
          runningClonePath ??= tracked.destinationPath;
        } else {
          retryClonePath ??= tracked.destinationPath;
        }
      }
      if (project.archivedAt === null) continue;
      const identity: RepositoryIdentity | null = yield* repoResolver
        .resolve(project.workspaceRoot)
        .pipe(Effect.orElseSucceed(() => null));
      if (fleetRepositoryIdentity(identity).repository === normalized) {
        archivedMatches.push({
          projectId: project.projectId,
          workspaceRoot: project.workspaceRoot,
          usable: hasUsableCheckoutSync(project.workspaceRoot),
        });
      }
    }
    const trackedClonePath = runningClonePath ?? retryClonePath;
    const singleArchived = archivedMatches.length === 1 ? archivedMatches[0] : undefined;
    const effectivePath =
      trackedClonePath ??
      (singleArchived?.usable === true ? singleArchived.workspaceRoot : destinationPath);
    return {
      destinationPath: effectivePath,
      displayPath: shortenHomeDir(effectivePath),
      ...(trackedClonePath !== undefined || singleArchived === undefined
        ? {}
        : {
            archivedProjectId: singleArchived.projectId,
            archivedHasUsableCheckout: singleArchived.usable,
          }),
    };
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
      // A working active checkout wins over archived matches or unfinished clone attempts.
      let unfinished: (typeof existingProjects)[number] | undefined;
      let occupied: { readonly projectId: ProjectId; readonly folder: string } | undefined;
      const archivedUsable: Array<{
        readonly project: (typeof existingProjects)[number];
        readonly identity: RepositoryIdentity | null;
      }> = [];
      for (const project of existingProjects) {
        const tracked = yield* cloneTracker.get(project.projectId);
        const clonedThisRepo: boolean =
          tracked != null && normalizeRepoIdentifier(tracked.remoteUrl) === normalized;
        if (clonedThisRepo && tracked?.phase === "running") {
          unfinished = project;
          continue;
        }
        if (clonedThisRepo && tracked?.phase !== "done") {
          const folder = gitFolder(tracked?.destinationPath ?? project.workspaceRoot);
          if (folder !== undefined) occupied ??= { projectId: project.projectId, folder };
          else unfinished ??= project;
          continue;
        }
        const identity: RepositoryIdentity | null = yield* repoResolver
          .resolve(project.workspaceRoot)
          .pipe(Effect.orElseSucceed(() => null));
        const freshDoneClone: boolean =
          clonedThisRepo &&
          tracked?.phase === "done" &&
          sameFolder(tracked.destinationPath, project.workspaceRoot);
        const projectRepo: string | null =
          fleetRepositoryIdentity(identity).repository ?? (freshDoneClone ? normalized : null);
        if (projectRepo === normalized) {
          if (project.archivedAt !== null && !freshDoneClone) {
            if (hasUsableCheckoutSync(project.workspaceRoot)) {
              const freshIdentity = yield* repoResolver
                .resolve(project.workspaceRoot, { refresh: true })
                .pipe(Effect.orElseSucceed(() => null));
              if (fleetRepositoryIdentity(freshIdentity).repository === normalized) {
                archivedUsable.push({ project, identity: freshIdentity });
              }
            }
            continue;
          }
          if (project.archivedAt !== null && freshDoneClone) {
            yield* projectService
              .update({
                commandId: CommandId.make(
                  `fleet-clone-done:${project.projectId}:${NodeCrypto.randomUUID()}`,
                ),
                projectId: project.projectId,
                archived: false,
              })
              .pipe(Effect.ignore);
          }
          // After a server restart, a partial `.git`-only clone has no tracker entry left;
          // refuse importing into a broken checkout instead of treating it as present (B4).
          if (tracked === null && isBrokenPartialCloneSync(project.workspaceRoot)) {
            occupied ??= { projectId: project.projectId, folder: project.workspaceRoot };
            continue;
          }
          const nowIso = yield* nowIsoEffect;
          db.recordRepoPresence({
            repository: normalized,
            environmentId,
            projectId: project.projectId,
            workspaceRoot: project.workspaceRoot,
            title: project.title,
            remoteUrl:
              fleetRepositoryIdentity(identity).remoteUrl ??
              (tracked ? withoutRemoteUrlCredentials(tracked.remoteUrl) : null) ??
              catalogEntry?.remoteUrl ??
              null,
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

      if (unfinished === undefined && occupied !== undefined) {
        const tracked = yield* cloneTracker.get(occupied.projectId);
        return yield* occupiedError(occupied.folder, tracked?.error);
      }

      // If no active checkout or in-flight clone exists and a single archived match has a usable
      // checkout on disk, un-archive and reuse it instead of cloning a duplicate.
      if (unfinished === undefined && archivedUsable.length === 1) {
        const restored = archivedUsable[0]!;
        yield* projectService
          .update({
            commandId: CommandId.make(
              `fleet-restore-archived:${restored.project.projectId}:${NodeCrypto.randomUUID()}`,
            ),
            projectId: restored.project.projectId,
            archived: false,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new FleetError({
                  message: "Failed to restore the archived repository project.",
                  cause,
                }),
            ),
          );
        const nowIso = yield* nowIsoEffect;
        db.recordRepoPresence({
          repository: normalized,
          environmentId,
          projectId: restored.project.projectId,
          workspaceRoot: restored.project.workspaceRoot,
          title: restored.project.title,
          remoteUrl:
            fleetRepositoryIdentity(restored.identity).remoteUrl ?? catalogEntry?.remoteUrl ?? null,
          nowIso,
        });
        return {
          status: "already_present" as const,
          repository: normalized,
          projectId: restored.project.projectId,
          workspaceRoot: restored.project.workspaceRoot,
          title: restored.project.title,
          restoredArchived: true as const,
        };
      }

      if (unfinished !== undefined) {
        const project = unfinished;
        const previous = yield* cloneTracker.get(project.projectId);
        if (previous?.phase === "failed" || previous?.phase === "cancelled") {
          // Read again: a clone that was running when the scan started may have failed since.
          const folder = gitFolder(previous.destinationPath);
          if (folder !== undefined) return yield* occupiedError(folder, previous.error);
        }
        // A moved project no longer points at the folder the tracker clones into.
        if (previous && !sameFolder(previous.destinationPath, project.workspaceRoot)) {
          return yield* new FleetError({
            message: `An earlier clone went to ${previous.destinationPath}, but its project now points at ${project.workspaceRoot}, so it can't be used or retried. Removing that project deletes ${previous.destinationPath} unless the clone finished, so let the clone settle and move anything you want to keep out of it before removing the project.`,
          });
        }
        if (previous?.phase === "failed" || previous?.phase === "cancelled") {
          // Status polling must surface failure/cancellation promptly instead of retrying.
          if (input.poll === true) {
            return yield* new FleetError({
              message:
                previous.error ||
                (previous.phase === "cancelled"
                  ? "The repository clone was cancelled on the target machine."
                  : "The repository clone failed on the target machine."),
            });
          }
          const refused = dotGitError(previous.destinationPath);
          if (refused) return yield* refused;
          yield* cloneTracker
            .retry(project.projectId)
            .pipe(Effect.mapError((cause) => new FleetError({ message: cause.message, cause })));
        }
        if (input.wait !== false) yield* waitForClone(project.projectId);
        const tracked = yield* cloneTracker.get(project.projectId);
        if (!tracked) {
          return yield* new FleetError({
            message: "The repository clone was removed before it finished.",
          });
        }
        if (tracked.phase === "failed" || tracked.phase === "cancelled") {
          return yield* new FleetError({
            message: tracked.error || "The repository clone needs retrying.",
          });
        }
        if (tracked.phase === "done") {
          db.recordRepoPresence({
            repository: normalized,
            environmentId,
            projectId: project.projectId,
            workspaceRoot: project.workspaceRoot,
            title: project.title,
            remoteUrl: withoutRemoteUrlCredentials(tracked.remoteUrl),
            nowIso: yield* nowIsoEffect,
          });
        }
        return {
          status: tracked.phase === "running" ? ("cloning" as const) : ("already_present" as const),
          repository: normalized,
          projectId: project.projectId,
          workspaceRoot: project.workspaceRoot,
          title: project.title,
        };
      }

      if (input.poll === true) {
        return yield* new FleetError({
          message: "The repository clone was interrupted on the target machine. Retry the move.",
        });
      }

      // 2. Resolve destination path from explicit arg -> machine override -> catalog -> defaultCloneRoot (honoring ghqCloneLayout).
      const currentSettings = yield* settings.getSettings.pipe(
        Effect.mapError(
          (cause) => new FleetError({ message: "Failed to read server settings.", cause }),
        ),
      );
      const remoteUrl =
        input.remoteUrl ??
        catalogEntry?.remoteUrl ??
        (input.repository.includes("://") || input.repository.startsWith("git@")
          ? input.repository
          : defaultRemoteUrlForRepo(normalized));
      const destinationPath = resolveCloneDestination({
        repository: normalized,
        remoteUrl,
        ghqCloneLayout: currentSettings.ghqCloneLayout,
        ...(input.destinationPath !== undefined
          ? { explicitDestinationPath: input.destinationPath }
          : {}),
        catalogDir: catalogEntry?.dir ?? null,
        catalogPath: catalogEntry?.path ?? null,
        config: { ...config, defaultCloneRoot: yield* cloneRoot() },
      });
      const refused = dotGitError(destinationPath);
      if (refused) return yield* refused;

      const title =
        input.title ?? catalogEntry?.title ?? (normalized.split("/").at(-1) || normalized);
      let projectId = ProjectId.make(NodeCrypto.randomUUID());
      let cloned = false;
      const started = yield* startProjectClone({
        projectId,
        title,
        remoteUrl,
        destinationPath,
        createdAt: yield* nowIsoEffect,
        reuseExistingCheckout: true,
      }).pipe(Effect.result);
      if (Result.isFailure(started)) {
        // Two concurrent ensureRepo calls for the SAME repository can race into ProjectCloneStart:
        // join the running clone only when the repository identity matches; a shared destination
        // for a different repository is a conflict.
        const racedProjects = yield* projectStore.list().pipe(Effect.orElseSucceed(() => []));
        for (const candidate of racedProjects) {
          const tracked = yield* cloneTracker.get(candidate.projectId);
          if (tracked?.phase !== "running") continue;
          if (normalizeRepoIdentifier(tracked.remoteUrl) === normalized) {
            if (input.wait !== false) yield* waitForClone(candidate.projectId);
            const after = yield* cloneTracker.get(candidate.projectId);
            if (!after || after.phase === "failed" || after.phase === "cancelled") {
              return yield* new FleetError({
                message: after?.error || "The repository clone failed.",
              });
            }
            return {
              status:
                after.phase === "running" ? ("cloning" as const) : ("already_present" as const),
              repository: normalized,
              projectId: candidate.projectId,
              workspaceRoot: candidate.workspaceRoot,
              title: candidate.title,
            };
          }
          if (sameFolder(tracked.destinationPath, destinationPath)) {
            return yield* new FleetError({
              message: `${destinationPath} is already being cloned for another repository. Move it or change the clone folder in Settings.`,
            });
          }
        }
        const cause = started.failure;
        const message = cause.message.includes(destinationPath)
          ? cause.message
          : `${destinationPath}: ${cause.message}`;
        return yield* new FleetError({
          message: `Failed to start the repository clone: ${message}`,
          cause,
        });
      }
      const result = started.success;
      projectId = result.projectId;
      if (result.existingCheckout) {
        // Existing matching checkout was attached (and un-archived if needed) without cloning.
      } else if (input.wait === false) {
        return {
          status: "cloning" as const,
          repository: normalized,
          projectId,
          workspaceRoot: result.cwd,
          title,
        };
      } else {
        yield* waitForClone(projectId);
        cloned = true;
      }

      const nowIso = yield* nowIsoEffect;
      db.recordRepoPresence({
        repository: normalized,
        environmentId,
        projectId,
        workspaceRoot: destinationPath,
        title,
        remoteUrl: withoutRemoteUrlCredentials(remoteUrl),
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

  if (options.startBackgroundLoop !== false && Option.isSome(profileOption)) {
    yield* profileOption.value.fleetChanges.pipe(
      Stream.runForEach(() => reconcileMembership),
      Effect.forkScoped,
    );
  }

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
    notifySettings,
    readPeerUsage,
    search,
    searchLocalIndex,
    status,
    updateConfig,
    syncNow,
    getLocalFeed,
    listRepos,
    listLocalRepos,
    upsertRepo,
    importReposJson,
    ensureRepo,
    previewCloneDestination,
  });
});

export const layer = Layer.effect(FleetService, make());

export const makeLayer = (options: FleetServiceOptions) =>
  Layer.effect(FleetService, make(options));
