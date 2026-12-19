import { productEnv } from "@t3tools/shared/productHome";
import { linkClientMachineName } from "@t3tools/shared/productIdentity";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Profile metadata cache lives in ~/.velo/userdata/.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Path join for profile cache JSON.
import * as NodePath from "node:path";

import {
  VeloRemoteError,
  codexIdentity,
  isCodexFleetIdentity,
  type CodexFleetAccountsSaveInput,
  type CodexFleetAccountsSnapshot,
  type HubAccountsInput,
  type HubAccountsSnapshot,
  type HubAccountsError,
  type VeloConfigRepoRef,
  type VeloFleetAuthExchangeResponse,
  type VeloFleetAutoLinkStatus,
  type VeloProfileConfigureInput,
  type VeloProfileMintRemotePairingInput,
  type VeloProfilePollDeviceAuthInput,
  type VeloProfilePollDeviceAuthResult,
  type VeloProfileStartDeviceAuthInput,
  type VeloProfileStartDeviceAuthResult,
  type VeloProfileStatus,
  type VeloRemovedEnvironment,
  type VeloPublishedEndpoint,
  type VeloPublishedEnvironment,
} from "@t3tools/contracts";
import {
  clearRemovalMarkerInRepo,
  pickConfigRepo,
  verifyConfigRepo,
  readFleetRemovals,
  readRemovalMarkerInRepo,
  safeEnvironmentFileKey,
  writeRemovalMarkerInRepo,
  deletePublishedEnvironmentInRepo,
  discoverInstalledConfigRepos,
  exchangeGitHubTokenForRemotePairing,
  FleetExchangeError,
  fetchGitHubUser,
  isEligibleAutomaticSearchHost,
  listFleetRepoDirectory,
  pickAutomaticSearchHost,
  pollGitHubDeviceFlow,
  refreshGitHubDeviceTokens,
  removeEnvironmentFromRepo,
  startGitHubDeviceFlow,
  upsertProfileAndEnvironmentInRepo,
  type GitHubAuthTokens,
} from "@t3tools/shared/velo/githubApp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Stream from "effect/Stream";
import {
  type EnvironmentId,
  type FleetSearchHostChoice,
  type HubRoutingPolicy,
  type UsageHostChoice,
  decodeHubRoutingPolicy,
  decodeUsageHostChoice,
} from "@t3tools/contracts";
import { syncCodexAccounts, type CodexRosterChange } from "../usage/codexAccountsFile.ts";
import type { UsageHostReport } from "../usage/hostConfigStream.ts";
import {
  type HostFileKind,
  readHostFile,
  saveHostFile,
  usageHostRecord,
} from "../usage/hostFile.ts";
import {
  newerHubRoutingPolicy,
  readHubRoutingFile,
  saveHubRoutingFile,
} from "../usage/hubRoutingFile.ts";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import {
  LEGACY_GITHUB_AUTH_SECRET_NAME,
  LEGACY_PROFILE_FILENAME,
} from "@t3tools/shared/legacyIdentity";
import { pickStateFilename } from "@t3tools/shared/productIdentity";
import * as DirectEndpoints from "../../environment/DirectEndpoints.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { PEER_LINK_PAIRING_SUBJECT_PREFIX } from "../../persistence/AuthPairingLinks.ts";
import * as CloudflareTunnelService from "./CloudflareTunnelService.ts";
import { readBundledBuildInfo } from "./VeloUpdateService.ts";
import * as FleetDiagnostics from "../FleetDiagnostics.ts";
import { FeedTokenStore } from "./feedTokens.ts";

export const VELO_GITHUB_AUTH_SECRET_NAME = "velo-github-auth";
const isFleetExchangeError = Schema.is(FleetExchangeError);
const VELO_PROFILE_FILENAME = "velo-profile.json";
export function resolveProfilePath(stateDir: string): string {
  return NodePath.join(
    stateDir,
    pickStateFilename(
      (name) => NodeFS.existsSync(NodePath.join(stateDir, name)),
      VELO_PROFILE_FILENAME,
      LEGACY_PROFILE_FILENAME,
    ),
  );
}
const PROFILE_SYNC_INTERVAL = Duration.minutes(5);
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

interface PersistedVeloProfileState {
  readonly usageHost: UsageHostChoice | null;
  readonly searchHost: FleetSearchHostChoice | null;
  readonly hubRoutingPolicy: HubRoutingPolicy | null;
  readonly githubClientId: string | null;
  readonly githubAppSlug: string | null;
  readonly ownerGithubId: number | null;
  readonly ownerLogin: string | null;
  readonly configRepo: VeloConfigRepoRef | null;
  readonly availableRepos: ReadonlyArray<VeloConfigRepoRef>;
  readonly requireDeviceApproval: boolean;
  readonly lastSyncedAt: string | null;
  readonly lastSyncError: string | null;
  readonly environments: ReadonlyArray<VeloPublishedEnvironment>;
  /**
   * The config repo whose `search-host.json` a sync has read. A profile saved before search hosts
   * existed has a `lastSyncedAt` but never read it, so mirrors stay until this matches.
   */
  readonly searchHostSyncedFor: string | null;
  /** True when this Mac has a removal marker in the config repo and must not publish or link. */
  readonly removedFromFleet: boolean;
  /** Last processed removal marker timestamps keyed by environmentId, for one-shot D6 revocation. */
  readonly processedRemovals: Readonly<Record<string, string>>;
}

const DEFAULT_PROFILE_STATE = (): PersistedVeloProfileState => ({
  usageHost: null,
  searchHost: null,
  hubRoutingPolicy: null,
  githubClientId:
    productEnv(process.env, "GITHUB_CLIENT_ID") || readBundledBuildInfo().githubClientId || null,
  githubAppSlug: productEnv(process.env, "GITHUB_APP_SLUG") || null,
  ownerGithubId: null,
  ownerLogin: null,
  configRepo: null,
  availableRepos: [],
  requireDeviceApproval: false,
  lastSyncedAt: null,
  lastSyncError: null,
  environments: [],
  searchHostSyncedFor: null,
  removedFromFleet: false,
  processedRemovals: {},
});

function readProfileStateSync(profilePath: string): PersistedVeloProfileState {
  const defaults = DEFAULT_PROFILE_STATE();
  try {
    if (!NodeFS.existsSync(profilePath)) return defaults;
    const raw = JSON.parse(
      NodeFS.readFileSync(profilePath, "utf8"),
    ) as Partial<PersistedVeloProfileState>;
    return {
      usageHost: Option.getOrNull(decodeUsageHostChoice(raw.usageHost)),
      searchHost: Option.getOrNull(decodeUsageHostChoice(raw.searchHost)),
      hubRoutingPolicy: Option.getOrNull(decodeHubRoutingPolicy(raw.hubRoutingPolicy)),
      githubClientId:
        typeof raw.githubClientId === "string" && raw.githubClientId.trim()
          ? raw.githubClientId.trim()
          : defaults.githubClientId,
      githubAppSlug:
        typeof raw.githubAppSlug === "string" && raw.githubAppSlug.trim()
          ? raw.githubAppSlug.trim()
          : defaults.githubAppSlug,
      ownerGithubId: typeof raw.ownerGithubId === "number" ? raw.ownerGithubId : null,
      ownerLogin: typeof raw.ownerLogin === "string" ? raw.ownerLogin : null,
      configRepo: raw.configRepo ?? null,
      availableRepos: Array.isArray(raw.availableRepos) ? raw.availableRepos : [],
      requireDeviceApproval: raw.requireDeviceApproval === true,
      lastSyncedAt: typeof raw.lastSyncedAt === "string" ? raw.lastSyncedAt : null,
      lastSyncError: typeof raw.lastSyncError === "string" ? raw.lastSyncError : null,
      environments: Array.isArray(raw.environments) ? raw.environments : [],
      searchHostSyncedFor:
        typeof raw.searchHostSyncedFor === "string" ? raw.searchHostSyncedFor : null,
      removedFromFleet: raw.removedFromFleet === true,
      processedRemovals:
        raw.processedRemovals && typeof raw.processedRemovals === "object"
          ? Object.fromEntries(
              Object.entries(raw.processedRemovals).filter(
                (entry): entry is [string, string] => typeof entry[1] === "string",
              ),
            )
          : {},
    };
  } catch {
    return defaults;
  }
}

/** Keeps the later of two saved host choices; a retried save always carries a later time. */
function newerHostChoice<T extends { readonly savedAt: string }>(
  previous: T | null,
  next: T | null,
): T | null {
  if (!previous) return next;
  if (!next) return previous;
  return Date.parse(previous.savedAt) > Date.parse(next.savedAt) ? previous : next;
}

function parseStoredTokensBytes(bytes: Uint8Array): GitHubAuthTokens | null {
  try {
    const parsed = JSON.parse(Buffer.from(bytes).toString("utf8")) as Partial<GitHubAuthTokens>;
    if (typeof parsed.accessToken !== "string" || !parsed.accessToken.trim()) return null;
    return {
      accessToken: parsed.accessToken.trim(),
      refreshToken: typeof parsed.refreshToken === "string" ? parsed.refreshToken : null,
      expiresAtEpochMs:
        typeof parsed.expiresAtEpochMs === "number" ? parsed.expiresAtEpochMs : null,
      refreshTokenExpiresAtEpochMs:
        typeof parsed.refreshTokenExpiresAtEpochMs === "number"
          ? parsed.refreshTokenExpiresAtEpochMs
          : null,
    };
  } catch {
    return null;
  }
}

function encodeStoredTokensBytes(tokens: GitHubAuthTokens): Uint8Array {
  return Buffer.from(JSON.stringify(tokens), "utf8");
}

function writeProfileStateSync(profilePath: string, state: PersistedVeloProfileState): void {
  NodeFS.mkdirSync(NodePath.dirname(profilePath), { recursive: true });
  NodeFS.writeFileSync(profilePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function sameDestination(a: VeloConfigRepoRef | null, b: VeloConfigRepoRef | null) {
  return (
    a?.fullName === b?.fullName &&
    (a?.repositoryId === undefined || a.repositoryId === b?.repositoryId)
  );
}

const remoteError = (cause: unknown) =>
  new VeloRemoteError({
    message: cause instanceof Error ? cause.message : String(cause),
  });

/**
 * The owner and sign-in generation a GitHub check ran under. Sign-out, a new owner and "revoke all
 * others" each start a new generation, so a check that was still waiting on GitHub cannot mint.
 */
export interface OwnerAuthFence {
  readonly ownerGithubId: number;
  readonly authGeneration: number;
}

export type OwnerTokenVerificationResult =
  | {
      readonly ok: true;
      readonly ownerGithubId: number;
      readonly ownerLogin: string;
      readonly fence: OwnerAuthFence;
    }
  | {
      readonly ok: false;
      readonly status: 401 | 403;
      readonly code:
        | "owner_not_configured"
        | "invalid_github_token"
        | "github_user_mismatch"
        | "github_app_mismatch"
        | "owner_changed";
      readonly message: string;
    };

/** The sign-in a GitHub check ran under ended before a credential was issued. */
export class OwnerAuthChanged extends Schema.TaggedError<OwnerAuthChanged>()("OwnerAuthChanged", {
  message: Schema.String,
}) {}

export const OWNER_AUTH_CHANGED_MESSAGE =
  "This Mac's GitHub sign-in changed while the request was being checked.";

/** The Mac runs a Velo from before read-only feeds, so it refused the `feed` exchange. */
export class FeedPurposeUnsupported extends Schema.TaggedError<FeedPurposeUnsupported>()(
  "FeedPurposeUnsupported",
  { message: Schema.String },
) {}

export const FEED_PURPOSE_UNSUPPORTED_MESSAGE =
  "Update Velo on this Mac to enable read-only fleet feeds.";

/** What the fleet mirror needs from the profile: who is the search host and where each Mac is. */
export interface FleetSearchHostView {
  readonly localEnvironmentId: EnvironmentId;
  readonly searchHost: FleetSearchHostChoice | null;
  /** False until a signed-in sync has read the fleet list at least once. */
  readonly fleetKnown: boolean;
  readonly departed?: boolean;
  readonly generation?: number;
  readonly isCurrent?: () => boolean;
  /** False until a sync has read `search-host.json` from the current config repo. */
  readonly searchHostKnown: boolean;
  readonly environments: ReadonlyArray<VeloPublishedEnvironment>;
}

export interface HubRoutingFleetReport {
  readonly policy: HubRoutingPolicy | null;
  readonly fleetConnected: boolean;
  readonly writable: boolean;
}

export interface FleetSettingsAuthContext {
  readonly localEnvironmentId: EnvironmentId;
  readonly fleetConnected: boolean;
  readonly writable: boolean;
  readonly removedFromFleet: boolean;
  readonly configRepo: VeloConfigRepoRef | null;
  readonly accessToken: string | null;
  readonly fence: OwnerAuthFence | null;
  readonly environments: ReadonlyArray<VeloPublishedEnvironment>;
}

export interface FleetProfileServiceShape {
  readonly usageHostState: Effect.Effect<UsageHostReport>;
  readonly usageHostChanges: Stream.Stream<UsageHostReport>;
  readonly hubRoutingState: Effect.Effect<HubRoutingFleetReport>;
  readonly hubRoutingChanges: Stream.Stream<HubRoutingFleetReport>;
  readonly codexAccounts: (
    action?: CodexFleetAccountsSaveInput,
    list?: (input: HubAccountsInput) => Effect.Effect<HubAccountsSnapshot, HubAccountsError>,
  ) => Effect.Effect<CodexFleetAccountsSnapshot, VeloRemoteError>;
  readonly saveHubRoutingPolicy: (
    policy: HubRoutingPolicy,
  ) => Effect.Effect<HubRoutingPolicy, VeloRemoteError>;
  readonly validateSettingsAccess?: (
    ctx: FleetSettingsAuthContext,
  ) => Effect.Effect<boolean, VeloRemoteError>;
  readonly getFleetSettingsContext?: () => Effect.Effect<FleetSettingsAuthContext>;
  /** Non-refreshing read of profile state for read-only snapshot building. */
  readonly getFleetSettingsState?: () => Effect.Effect<FleetSettingsAuthContext>;
  readonly setUsageHost: (
    environmentId: EnvironmentId | null,
  ) => Effect.Effect<UsageHostChoice, VeloRemoteError>;
  readonly setSearchHost: (
    environmentId: EnvironmentId | null,
  ) => Effect.Effect<FleetSearchHostChoice, VeloRemoteError>;
  readonly searchHostView: Effect.Effect<FleetSearchHostView>;
  /** Asks another fleet Mac for a token that only its fleet feed route accepts. */
  readonly mintFeedCredential: (input: {
    readonly targetBaseUrl: string;
    readonly expectedEnvironmentId: EnvironmentId;
  }) => Effect.Effect<VeloFleetAuthExchangeResponse, VeloRemoteError | FeedPurposeUnsupported>;
  readonly status: () => Effect.Effect<VeloProfileStatus, VeloRemoteError>;
  readonly startDeviceAuth: (
    input: VeloProfileStartDeviceAuthInput,
  ) => Effect.Effect<VeloProfileStartDeviceAuthResult, VeloRemoteError>;
  readonly pollDeviceAuth: (
    input: VeloProfilePollDeviceAuthInput,
  ) => Effect.Effect<VeloProfilePollDeviceAuthResult, VeloRemoteError>;
  readonly configure: (
    input: VeloProfileConfigureInput,
  ) => Effect.Effect<VeloProfileStatus, VeloRemoteError>;
  readonly syncNow: () => Effect.Effect<VeloProfileStatus, VeloRemoteError>;
  readonly signOut: () => Effect.Effect<VeloProfileStatus, VeloRemoteError>;
  readonly removeEnvironment: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<VeloProfileStatus, VeloRemoteError>;
  readonly rejoinFleet: () => Effect.Effect<VeloProfileStatus, VeloRemoteError>;
  readonly fleetChanges: Stream.Stream<VeloProfileStatus>;
  readonly reportAutoLinkStatuses: (
    statuses: ReadonlyArray<VeloFleetAutoLinkStatus>,
  ) => Effect.Effect<void>;
  readonly mintRemotePairing: (
    input: VeloProfileMintRemotePairingInput,
  ) => Effect.Effect<VeloFleetAuthExchangeResponse, VeloRemoteError>;
  readonly verifyOwnerToken: (
    githubAccessToken: string,
  ) => Effect.Effect<OwnerTokenVerificationResult>;
  /** Whether the sign-in `fence` returned by `verifyOwnerToken` still holds. */
  readonly checkAuthFence: (fence: OwnerAuthFence) => Effect.Effect<boolean>;
  /**
   * Issues a read-only token for this Mac's fleet feed under the fence `verifyOwnerToken` returned,
   * failing when that sign-in has since ended.
   */
  readonly issueFeedToken: (
    fence: OwnerAuthFence,
  ) => Effect.Effect<{ readonly token: string; readonly expiresAt: string }, OwnerAuthChanged>;
  readonly verifyFeedToken: (token: string) => Effect.Effect<boolean>;
}

export class FleetProfileService extends Context.Service<
  FleetProfileService,
  FleetProfileServiceShape
>()("t3/velo/remote/FleetProfileService") {}

const make = Effect.fn("FleetProfileService.make")(function* () {
  const record = yield* FleetDiagnostics.recorder;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const directEndpoints = yield* DirectEndpoints.DirectEndpoints;
  const tunnelService = yield* CloudflareTunnelService.CloudflareTunnelService;
  const environmentAuth = yield* Effect.serviceOption(EnvironmentAuth.EnvironmentAuth);
  const peerLinks = yield* Effect.serviceOption(PeerLinks.PeerLinks);

  const localEnvironmentId = yield* serverEnvironment.getEnvironmentId;
  const profilePath = resolveProfilePath(serverConfig.stateDir);
  const stateRef = yield* SubscriptionRef.make<PersistedVeloProfileState>(
    readProfileStateSync(profilePath),
  );
  // Kept outside stateRef so reconciler status updates never re-trigger fleetChanges.
  let autoLinkStatuses: ReadonlyArray<VeloFleetAutoLinkStatus> = [];
  const feedTokens = new FeedTokenStore();
  const serviceScope = yield* Effect.scope;
  const refreshLock = yield* Semaphore.make(1);
  let authGeneration = 0;
  let destinationVerified = false;
  let tokenVersion = 0;
  const endAuthGeneration = () => {
    feedTokens.clear();
    authGeneration += 1;
  };
  // "Revoke all others" in Connections also ends every feed token issued before it.
  const observeRevocations = Option.match(environmentAuth, {
    onNone: () => Effect.void,
    onSome: (auth) =>
      auth.otherSessionRevocationCount.pipe(
        Effect.map((count) => {
          if (feedTokens.observeRevocations(count)) authGeneration += 1;
        }),
      ),
  });
  yield* observeRevocations;

  const persistState = (updater: (prev: PersistedVeloProfileState) => PersistedVeloProfileState) =>
    SubscriptionRef.modify(stateRef, (prev) => {
      const next = updater(prev);
      if (next.ownerGithubId !== prev.ownerGithubId || next.githubClientId !== prev.githubClientId)
        tokenVersion++;
      // Feed tokens and exchange fences belong to the previous owner / GitHub app sign-in.
      if (
        next.ownerGithubId !== prev.ownerGithubId ||
        next.githubClientId !== prev.githubClientId ||
        (prev.configRepo !== null && !sameDestination(prev.configRepo, next.configRepo)) ||
        (prev.removedFromFleet && !next.removedFromFleet)
      ) {
        destinationVerified = false;
        autoLinkStatuses = [];
        endAuthGeneration();
      }
      return [next, next] as const;
    }).pipe(Effect.tap((next) => Effect.sync(() => writeProfileStateSync(profilePath, next))));

  /** Whether the sign-in `fence` was taken under is still the current one. */
  const fenceHolds = (fence: OwnerAuthFence) =>
    observeRevocations.pipe(
      Effect.andThen(SubscriptionRef.get(stateRef)),
      Effect.map(
        (state) =>
          !state.removedFromFleet &&
          state.ownerGithubId === fence.ownerGithubId &&
          authGeneration === fence.authGeneration,
      ),
    );

  const readStoredTokens = (): Effect.Effect<GitHubAuthTokens | null> =>
    secretStore.get(VELO_GITHUB_AUTH_SECRET_NAME).pipe(
      Effect.filterOrElse(Option.isSome, () => secretStore.get(LEGACY_GITHUB_AUTH_SECRET_NAME)),
      Effect.map((opt) => (Option.isSome(opt) ? parseStoredTokensBytes(opt.value) : null)),
      Effect.orElseSucceed(() => null),
    );

  const resolveSecretNameForWrite = () =>
    secretStore.get(VELO_GITHUB_AUTH_SECRET_NAME).pipe(
      Effect.flatMap((current) =>
        Option.isSome(current)
          ? Effect.succeed(VELO_GITHUB_AUTH_SECRET_NAME)
          : secretStore
              .get(LEGACY_GITHUB_AUTH_SECRET_NAME)
              .pipe(
                Effect.map((legacy) =>
                  Option.isSome(legacy)
                    ? LEGACY_GITHUB_AUTH_SECRET_NAME
                    : VELO_GITHUB_AUTH_SECRET_NAME,
                ),
              ),
      ),
      Effect.orElseSucceed(() => VELO_GITHUB_AUTH_SECRET_NAME),
    );

  const saveStoredTokens = (tokens: GitHubAuthTokens) =>
    resolveSecretNameForWrite().pipe(
      Effect.flatMap((secretName) => secretStore.set(secretName, encodeStoredTokensBytes(tokens))),
      Effect.tap(() =>
        Effect.sync(() => {
          tokenVersion += 1;
        }),
      ),
      Effect.mapError(
        (err) => new VeloRemoteError({ message: `Failed to store GitHub auth: ${err.message}` }),
      ),
    );

  const getValidAccessToken = Effect.fn("FleetProfileService.getValidAccessToken")(function* () {
    // GitHub consumes the refresh token once. A route timeout may cancel the wait, never the rotation.
    const refresh = refreshLock.withPermits(1)(
      Effect.gen(function* () {
        const tokens = yield* readStoredTokens();
        if (!tokens) return null;
        const now = yield* Clock.currentTimeMillis;
        const needsRefresh =
          tokens.expiresAtEpochMs !== null &&
          tokens.expiresAtEpochMs - now < TOKEN_REFRESH_MARGIN_MS;
        if (!needsRefresh) return tokens.accessToken;
        if (!tokens.refreshToken) return tokens.accessToken;

        const state = yield* SubscriptionRef.get(stateRef);
        if (!state.githubClientId) return tokens.accessToken;
        const startTokenVersion = tokenVersion;
        const refreshed = yield* Effect.tryPromise({
          try: () =>
            refreshGitHubDeviceTokens({
              clientId: state.githubClientId!,
              refreshToken: tokens.refreshToken!,
            }),
          catch: (cause) =>
            new VeloRemoteError({
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        }).pipe(Effect.tapError(() => record({ stage: "github-token", result: "error" })));
        // Do not overwrite tokens if sign-out or another sign-in ran while refresh was in flight.
        if (tokenVersion !== startTokenVersion) {
          const latest = yield* readStoredTokens();
          return latest?.accessToken ?? null;
        }
        yield* saveStoredTokens(refreshed).pipe(
          Effect.tapError(() => record({ stage: "github-token", result: "error" })),
        );
        return refreshed.accessToken;
      }),
    );
    const fiber = yield* Effect.forkIn(refresh, serviceScope);
    return yield* Fiber.join(fiber);
  });

  const toStatus = (state: PersistedVeloProfileState, hasToken: boolean): VeloProfileStatus => ({
    signedIn: hasToken && state.ownerGithubId !== null,
    githubClientId: state.githubClientId,
    githubAppSlug: state.githubAppSlug,
    ownerGithubId: state.ownerGithubId,
    ownerLogin: state.ownerLogin,
    configRepo: state.configRepo,
    availableRepos: state.availableRepos,
    requireDeviceApproval: state.requireDeviceApproval,
    lastSyncedAt: state.lastSyncedAt,
    lastSyncError: state.lastSyncError,
    localEnvironmentId,
    environments: state.environments,
    removedFromFleet: state.removedFromFleet,
    autoLinkStatuses,
  });

  /**
   * After ending the feed token generation, revoke every
   * inbound peer-link session (including links made before this build) plus unspent peer-link
   * pairing codes.
   */
  const revokeInboundFleetCredentials = Effect.fn(
    "FleetProfileService.revokeInboundFleetCredentials",
  )(function* () {
    if (Option.isNone(environmentAuth)) return true;
    const auth = environmentAuth.value;
    let complete = true;
    const activeSessions = yield* Effect.exit(auth.listSessions());
    if (Exit.isFailure(activeSessions)) complete = false;
    else
      for (const session of activeSessions.value) {
        if (
          session.subject === "mcp-client" &&
          linkClientMachineName(session.client.label ?? "") !== null
        ) {
          if (Exit.isFailure(yield* Effect.exit(auth.revokeSession(session.sessionId))))
            complete = false;
        }
      }
    const activeLinks = yield* Effect.exit(auth.listPairingLinks());
    if (Exit.isFailure(activeLinks)) complete = false;
    else
      for (const link of activeLinks.value) {
        if (link.subject.startsWith(PEER_LINK_PAIRING_SUBJECT_PREFIX)) {
          if (Exit.isFailure(yield* Effect.exit(auth.revokePairingLink(link.id)))) complete = false;
        }
      }
    return complete;
  });

  const unlinkOutboundPeers = Effect.fn("FleetProfileService.unlinkOutboundPeers")(function* (
    environmentIds: ReadonlyArray<EnvironmentId>,
  ) {
    if (Option.isNone(peerLinks)) return true;
    let complete = true;
    for (const id of new Set(environmentIds)) {
      if (
        id !== localEnvironmentId &&
        Exit.isFailure(yield* Effect.exit(peerLinks.value.unlink(id)))
      )
        complete = false;
    }
    return complete;
  });

  const guardedFetch =
    (generation: number, onRequest?: (response: Response) => void): typeof fetch =>
    async (url, init) => {
      if (generation !== authGeneration) throw new Error(OWNER_AUTH_CHANGED_MESSAGE);
      // oxlint-disable-next-line effecttsgo/global-fetch -- Supply the cross-runtime GitHub client with a generation-guarded transport.
      const response = await fetch(url, init);
      onRequest?.(response);
      if (generation !== authGeneration) throw new Error(OWNER_AUTH_CHANGED_MESSAGE);
      return response;
    };

  const removalLock = yield* Semaphore.make(1);
  const applyRemovals = Effect.fn("FleetProfileService.applyRemovals")(function* (
    generation: number,
    markers: ReadonlyArray<VeloRemovedEnvironment>,
  ) {
    const state = yield* SubscriptionRef.get(stateRef);
    if (generation !== authGeneration) return null;
    const fresh = markers.filter(
      (marker) => state.processedRemovals[marker.environmentId] !== marker.removedAt,
    );
    if (fresh.length === 0) return generation;
    const removedIds = new Set(fresh.map((marker) => marker.environmentId));
    const local = state.removedFromFleet || removedIds.has(localEnvironmentId);
    // End the credential generation atomically with hiding the removed entries.
    let expected: number | undefined;
    yield* persistState((prev) => {
      if (generation !== authGeneration) return prev;
      endAuthGeneration();
      expected = authGeneration;
      if (local) destinationVerified = false;
      return {
        ...prev,
        removedFromFleet: local,
        environments: prev.environments.filter((entry) => !removedIds.has(entry.environmentId)),
      };
    });
    if (expected === undefined || authGeneration !== expected) return null;
    const revoked = yield* revokeInboundFleetCredentials();
    if (authGeneration !== expected) return null;
    // A previous failed attempt already hid the removed peers from the directory.
    const unlinked = yield* unlinkOutboundPeers([
      ...removedIds,
      ...(local ? state.environments.map((entry) => entry.environmentId) : []),
    ]);
    yield* record({
      stage: "revocation",
      result: revoked && unlinked ? "ok" : "retry",
      peers: removedIds.size,
    });
    if (authGeneration !== expected) return null;
    if (revoked && unlinked) {
      yield* persistState((prev) =>
        authGeneration !== expected
          ? prev
          : {
              ...prev,
              processedRemovals: {
                ...prev.processedRemovals,
                ...Object.fromEntries(fresh.map((m) => [m.environmentId, m.removedAt])),
              },
            },
      );
    }
    return expected;
  }, removalLock.withPermits(1));

  const validateSettingsAccess = Effect.fn("FleetProfileService.validateSettingsAccess")(function* (
    ctx: FleetSettingsAuthContext,
  ) {
    if (
      !ctx.fence ||
      !ctx.configRepo ||
      !ctx.accessToken ||
      !destinationVerified ||
      !(yield* fenceHolds(ctx.fence))
    )
      return false;
    const generation = ctx.fence.authGeneration;
    const repo = ctx.configRepo;
    const accessToken = ctx.accessToken;
    const guarded = guardedFetch(generation);
    const removed = yield* Effect.tryPromise({
      try: async () => {
        await verifyConfigRepo(accessToken, repo, guarded);
        return readRemovalMarkerInRepo(
          {
            ...repo,
            accessToken,
            filePath: `removed/${safeEnvironmentFileKey(localEnvironmentId)}.json`,
          },
          guarded,
        );
      },
      catch: remoteError,
    }).pipe(Effect.tapError(() => record({ stage: "membership", result: "error" })));
    const current = removed ? yield* applyRemovals(generation, [removed]) : generation;
    const valid =
      !removed && current === generation && destinationVerified && (yield* fenceHolds(ctx.fence));
    yield* record({ stage: "membership", result: valid ? "ok" : "stale" });
    return valid;
  });

  const usageHostReport = (
    state: PersistedVeloProfileState,
    hasToken: boolean,
  ): UsageHostReport => {
    const active =
      hasToken &&
      state.ownerGithubId !== null &&
      state.configRepo !== null &&
      !state.removedFromFleet;
    const writable = active && state.lastSyncError === null;
    return {
      mtalkUsageHost: writable ? state.usageHost : null,
      mtalkUsageHostWritable: writable,
      // Routing needs the search host even while a sync is failing, so it is not gated on writable.
      mtalkSearchHost: active ? state.searchHost : null,
    };
  };

  const collectLocalEndpoints = Effect.fn("FleetProfileService.collectLocalEndpoints")(
    function* (): Effect.fn.Return<ReadonlyArray<VeloPublishedEndpoint>> {
      const endpoints: VeloPublishedEndpoint[] = [];
      const seen = new Set<string>();
      const pushUnique = (kind: VeloPublishedEndpoint["kind"], rawUrl: string) => {
        const url = rawUrl.replace(/\/+$/, "");
        if (!url || seen.has(url)) return;
        seen.add(url);
        endpoints.push({ kind, url });
      };

      const tunnelUrl = yield* tunnelService.getPublicUrl();
      if (tunnelUrl) pushUnique("cloudflare", tunnelUrl);

      const direct = yield* directEndpoints.resolveAvailable();
      for (const ep of direct) {
        if (ep.kind === "tailnet") pushUnique("tailscale", ep.httpBaseUrl);
        else if (ep.kind === "lan") pushUnique("lan", ep.httpBaseUrl);
      }
      return endpoints;
    },
  );

  const refreshProfile = Effect.fn("FleetProfileService.refreshProfile")(function* () {
    let generation = authGeneration;
    const accessToken = yield* getValidAccessToken();
    const state = yield* SubscriptionRef.get(stateRef);
    if (
      !accessToken ||
      state.ownerGithubId === null ||
      state.ownerLogin === null ||
      generation !== authGeneration
    ) {
      return toStatus(state, accessToken !== null);
    }
    const started = yield* Clock.currentTimeMillis;
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    let stage: "discovery" | "directory" | "publication" | "policy" = "discovery";
    let requests = 0;
    let failureStatus: number | undefined;
    const count = (response: Response) => {
      requests++;
      if (!response.ok && response.status !== 404) failureStatus = response.status;
    };
    const stale = Effect.gen(function* () {
      yield* record({ stage, result: "stale", requests });
      return toStatus(yield* SubscriptionRef.get(stateRef), (yield* readStoredTokens()) !== null);
    });
    const refresh = Effect.gen(function* () {
      let guarded = guardedFetch(generation, count);
      const repos = yield* Effect.tryPromise({
        try: () => discoverInstalledConfigRepos(accessToken, guarded),
        catch: remoteError,
      });
      if (generation !== authGeneration) return yield* stale;
      const selected = pickConfigRepo(repos, state.configRepo);
      if (!selected) {
        destinationVerified = false;
        const next = yield* persistState((prev) =>
          generation !== authGeneration
            ? prev
            : {
                ...prev,
                availableRepos: repos,
                lastSyncError: state.configRepo
                  ? "Cannot verify the selected private fleet repository. Restore access or select a repository."
                  : "Select a private fleet repository or install the GitHub App on a private velo-config repo.",
              },
        );
        yield* record({ stage, result: "paused", requests });
        return toStatus(next, true);
      }
      // Bind legacy name-only profiles once, including when a subsequent policy read fails.
      if (state.configRepo?.repositoryId === undefined) {
        yield* persistState((prev) =>
          generation !== authGeneration
            ? prev
            : {
                ...prev,
                availableRepos: repos,
                configRepo: selected,
              },
        );
        if (authGeneration !== generation) return yield* stale;
      }
      const repo = { accessToken, owner: selected.owner, repo: selected.repo };
      stage = "directory";
      const readRemovals = Effect.gen(function* () {
        const { markers, complete } = yield* Effect.tryPromise({
          try: () => readFleetRemovals(repo, guarded),
          catch: remoteError,
        });
        const current = yield* applyRemovals(generation, markers);
        if (current === null || current !== authGeneration) return null;
        generation = current;
        if (!complete)
          return yield* new VeloRemoteError({ message: "Incomplete fleet removal directory." });
        guarded = guardedFetch(current, count);
        return markers;
      });
      const markers = yield* readRemovals;
      if (!markers) return yield* stale;
      let localRemoved =
        state.removedFromFleet ||
        markers.some((entry) => entry.environmentId === localEnvironmentId);
      let directory = yield* Effect.tryPromise({
        try: () => listFleetRepoDirectory(repo, guarded, markers),
        catch: remoteError,
      });
      const label =
        NodeOS.hostname()
          .replace(/\.local$/i, "")
          .trim() || "Velo Mac";
      if (!localRemoved) {
        stage = "publication";
        const platform = yield* HostProcess.Platform;
        const endpoints = yield* collectLocalEndpoints();
        const changed = yield* Effect.tryPromise({
          try: () =>
            upsertProfileAndEnvironmentInRepo(
              {
                ...repo,
                profileDoc: {
                  version: 1,
                  ownerGithubId: state.ownerGithubId!,
                  ownerLogin: state.ownerLogin!,
                  updatedAt: nowIso,
                },
                environmentDoc: {
                  version: 1,
                  environmentId: localEnvironmentId,
                  label,
                  platform,
                  endpoints,
                  updatedAt: nowIso,
                  autoLink: true,
                },
              },
              guarded,
            ),
          catch: remoteError,
        });
        stage = "directory";
        const after = yield* readRemovals;
        if (!after) return yield* stale;
        localRemoved = after.some((entry) => entry.environmentId === localEnvironmentId);
        if (
          changed ||
          markers.length !== after.length ||
          after.some(
            (marker, i) =>
              marker.environmentId !== markers[i]?.environmentId ||
              marker.removedAt !== markers[i]?.removedAt,
          )
        ) {
          directory = yield* Effect.tryPromise({
            try: () => listFleetRepoDirectory(repo, guarded, after),
            catch: remoteError,
          });
        }
      }
      if (localRemoved && directory.rawEnvironmentIds.has(localEnvironmentId)) {
        yield* Effect.tryPromise({
          try: () =>
            deletePublishedEnvironmentInRepo(
              { ...repo, environmentId: localEnvironmentId, label },
              guarded,
            ),
          catch: remoteError,
        });
      }
      stage = "policy";
      const [usageHost, initialSearchHost, hubRoutingPolicy] = yield* Effect.tryPromise({
        try: () =>
          Promise.all([
            readHostFile("usage", repo, guarded),
            readHostFile("search", repo, guarded),
            readHubRoutingFile(repo, guarded),
          ]),
        catch: remoteError,
      });
      let searchHost = initialSearchHost;
      const needsAutomaticSearchHost = (current: FleetSearchHostChoice | null) =>
        current?.environmentId == null ||
        (current.automatic === true &&
          !directory.environments.some(
            (entry) =>
              entry.environmentId === current.environmentId && isEligibleAutomaticSearchHost(entry),
          ));
      if (!localRemoved && needsAutomaticSearchHost(searchHost)) {
        const pick = pickAutomaticSearchHost(directory.environments);
        if (pick || (searchHost?.automatic && searchHost.environmentId !== null)) {
          searchHost = yield* Effect.tryPromise({
            try: () =>
              saveHostFile(
                "search",
                repo,
                usageHostRecord(pick?.environmentId ?? null, pick?.label ?? null, nowIso, true),
                guarded,
                { shouldReplace: needsAutomaticSearchHost },
              ),
            catch: remoteError,
          });
        }
      }
      if (authGeneration !== generation) return yield* stale;
      destinationVerified = !localRemoved;
      const next = yield* persistState((prev) =>
        generation !== authGeneration
          ? prev
          : {
              ...prev,
              availableRepos: repos,
              configRepo: selected,
              environments: directory.environments.filter(
                (entry) => !localRemoved || entry.environmentId !== localEnvironmentId,
              ),
              usageHost: newerHostChoice(prev.usageHost, usageHost),
              searchHost: newerHostChoice(prev.searchHost, searchHost),
              hubRoutingPolicy: newerHubRoutingPolicy(prev.hubRoutingPolicy, hubRoutingPolicy),
              searchHostSyncedFor: selected.fullName,
              removedFromFleet: localRemoved,
              processedRemovals: Object.fromEntries(
                directory.removed.flatMap((entry) =>
                  prev.processedRemovals[entry.environmentId] === entry.removedAt
                    ? [[entry.environmentId, entry.removedAt]]
                    : [],
                ),
              ),
              lastSyncedAt: nowIso,
              lastSyncError: null,
            },
      );
      yield* record({
        stage: "profile",
        result: localRemoved ? "removed" : "ok",
        requests,
        peers: next.environments.length,
        elapsedMs: (yield* Clock.currentTimeMillis) - started,
      });
      return toStatus(next, true);
    });
    return yield* refresh.pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (authGeneration !== generation) return yield* stale;
          if (stage === "discovery") destinationVerified = false;
          yield* persistState((prev) =>
            generation !== authGeneration ? prev : { ...prev, lastSyncError: error.message },
          );
          yield* record({
            stage,
            result: "error",
            requests,
            ...(failureStatus ? { status: failureStatus } : {}),
            elapsedMs: (yield* Clock.currentTimeMillis) - started,
          });
          return yield* error;
        }),
      ),
    );
  });

  let inFlight: { generation: number; run: ReturnType<typeof refreshProfile> } | undefined;
  const syncNow: FleetProfileServiceShape["syncNow"] = Effect.fn("FleetProfileService.syncNow")(
    function* () {
      if (inFlight?.generation === authGeneration) return yield* inFlight.run;
      const run: ReturnType<typeof refreshProfile> = yield* Effect.cached(
        refreshProfile().pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (inFlight?.run === run) inFlight = undefined;
            }),
          ),
        ),
      );
      inFlight = { generation: authGeneration, run };
      return yield* run;
    },
  );

  // Only a restored sign-in needs startup work. A new sign-in runs its own refresh.
  const restored = (yield* SubscriptionRef.get(stateRef)).ownerGithubId !== null;
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      if (!restored) yield* Effect.sleep(PROFILE_SYNC_INTERVAL);
      yield* syncNow().pipe(Effect.ignore, Effect.repeat(Schedule.spaced(PROFILE_SYNC_INTERVAL)));
    }),
  );

  const status: FleetProfileServiceShape["status"] = Effect.fn("FleetProfileService.status")(
    function* () {
      const state = yield* SubscriptionRef.get(stateRef);
      const tokens = yield* readStoredTokens();
      return toStatus(state, tokens !== null);
    },
  );

  const startDeviceAuth: FleetProfileServiceShape["startDeviceAuth"] = Effect.fn(
    "FleetProfileService.startDeviceAuth",
  )(function* (input) {
    const state = yield* SubscriptionRef.get(stateRef);
    const clientId = input.githubClientId?.trim() || state.githubClientId;
    const appSlug = input.githubAppSlug?.trim() || state.githubAppSlug;
    if (!clientId) {
      return yield* new VeloRemoteError({
        message:
          "GitHub App Client ID is not configured. Enter your GitHub App Client ID (or set VELO_GITHUB_CLIENT_ID) first.",
      });
    }
    if (clientId !== state.githubClientId || appSlug !== state.githubAppSlug) {
      yield* persistState((prev) => ({
        ...prev,
        githubClientId: clientId,
        githubAppSlug: appSlug,
      }));
    }
    return yield* Effect.tryPromise({
      try: () => startGitHubDeviceFlow(clientId),
      catch: (cause) =>
        new VeloRemoteError({
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });
  });

  const pollDeviceAuth: FleetProfileServiceShape["pollDeviceAuth"] = Effect.fn(
    "FleetProfileService.pollDeviceAuth",
  )(function* (input) {
    const state = yield* SubscriptionRef.get(stateRef);
    const clientId = input.githubClientId?.trim() || state.githubClientId;
    if (!clientId) {
      return yield* new VeloRemoteError({
        message: "GitHub App Client ID is not configured.",
      });
    }
    const pollResult = yield* Effect.tryPromise({
      try: () => pollGitHubDeviceFlow({ clientId, deviceCode: input.deviceCode }),
      catch: (cause) =>
        new VeloRemoteError({
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    if (pollResult.status !== "authorized") {
      return pollResult;
    }

    const user = yield* Effect.tryPromise({
      try: () => fetchGitHubUser(pollResult.tokens.accessToken),
      catch: (cause) =>
        new VeloRemoteError({
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    yield* saveStoredTokens(pollResult.tokens);
    endAuthGeneration();
    destinationVerified = false;
    const signedIn = yield* persistState((prev) => ({
      ...(prev.ownerGithubId !== null && prev.ownerGithubId !== user.id
        ? {
            ...DEFAULT_PROFILE_STATE(),
            githubAppSlug: prev.githubAppSlug,
            requireDeviceApproval: prev.requireDeviceApproval,
          }
        : prev),
      githubClientId: clientId,
      ownerGithubId: user.id,
      ownerLogin: user.login,
      removedFromFleet: false,
      lastSyncError: null,
    }));

    const signInGeneration = authGeneration;
    // Signing in again on a previously removed Mac clears its removal marker (row 4.5).
    yield* Effect.tryPromise({
      try: async () => {
        const repos = await discoverInstalledConfigRepos(pollResult.tokens.accessToken);
        const selectedRepo = pickConfigRepo(repos, signedIn.configRepo);
        if (!selectedRepo) return;
        await clearRemovalMarkerInRepo(
          {
            accessToken: pollResult.tokens.accessToken,
            owner: selectedRepo.owner,
            repo: selectedRepo.repo,
            environmentId: localEnvironmentId,
          },
          guardedFetch(signInGeneration),
        );
      },
      catch: () => undefined,
    }).pipe(Effect.ignore);

    const syncedStatus = yield* syncNow().pipe(Effect.catch(() => status()));
    return {
      status: "authorized" as const,
      profile: syncedStatus,
    };
  });

  const configure: FleetProfileServiceShape["configure"] = Effect.fn(
    "FleetProfileService.configure",
  )(function* (input) {
    const next = yield* persistState((prev) => {
      const nextRepo =
        input.configRepoFullName === undefined
          ? prev.configRepo
          : input.configRepoFullName === null
            ? null
            : (prev.availableRepos.find(
                (r) =>
                  r.isPrivate &&
                  r.repositoryId !== undefined &&
                  r.fullName === input.configRepoFullName,
              ) ?? prev.configRepo);
      const sameRepo = sameDestination(prev.configRepo, nextRepo);
      if (!prev.configRepo && nextRepo) endAuthGeneration();
      return {
        ...prev,
        removedFromFleet: sameRepo && prev.removedFromFleet,
        environments: sameRepo ? prev.environments : [],
        processedRemovals: sameRepo ? prev.processedRemovals : {},
        lastSyncedAt: sameRepo ? prev.lastSyncedAt : null,
        lastSyncError: sameRepo ? prev.lastSyncError : null,
        usageHost: sameRepo ? prev.usageHost : null,
        searchHost: sameRepo ? prev.searchHost : null,
        hubRoutingPolicy: sameRepo ? prev.hubRoutingPolicy : null,
        // Even switching back to a repo read before needs a fresh read of its search-host.json.
        searchHostSyncedFor: sameRepo ? prev.searchHostSyncedFor : null,
        githubClientId:
          input.githubClientId === undefined
            ? prev.githubClientId
            : input.githubClientId?.trim() || null,
        githubAppSlug:
          input.githubAppSlug === undefined
            ? prev.githubAppSlug
            : input.githubAppSlug?.trim() || null,
        configRepo: nextRepo,
        requireDeviceApproval:
          input.requireDeviceApproval === undefined
            ? prev.requireDeviceApproval
            : input.requireDeviceApproval,
      };
    });
    const tokens = yield* readStoredTokens();
    return toStatus(next, tokens !== null);
  });

  const setHost = Effect.fn("FleetProfileService.setHost")(function* (
    kind: HostFileKind,
    environmentId: EnvironmentId | null,
  ) {
    const generation = authGeneration;
    const accessToken = yield* getValidAccessToken();
    let state = yield* SubscriptionRef.get(stateRef);
    if (!accessToken || !state.configRepo)
      return yield* new VeloRemoteError({
        message: "Sign in to GitHub and select a config repository first.",
      });
    if (
      environmentId !== null &&
      !state.environments.some((entry) => entry.environmentId === environmentId)
    ) {
      yield* syncNow();
      state = yield* SubscriptionRef.get(stateRef);
    }
    if (!state.configRepo || state.removedFromFleet || generation !== authGeneration) {
      return yield* new VeloRemoteError({ message: OWNER_AUTH_CHANGED_MESSAGE });
    }
    const guarded = guardedFetch(generation);
    const repo = state.configRepo;
    yield* Effect.tryPromise({
      try: () => verifyConfigRepo(accessToken, repo, guarded),
      catch: remoteError,
    });
    const environment = state.environments.find((entry) => entry.environmentId === environmentId);
    if (environmentId !== null && !environment)
      return yield* new VeloRemoteError({ message: "Sync the fleet before choosing this Mac." });
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const choice =
      kind === "search" && environmentId === null
        ? (() => {
            const autoPick = pickAutomaticSearchHost(state.environments);
            return usageHostRecord(
              autoPick?.environmentId ?? null,
              autoPick?.label ?? null,
              nowIso,
              true,
            );
          })()
        : usageHostRecord(environmentId, environment?.label ?? null, nowIso);
    const saved = yield* Effect.tryPromise({
      try: () =>
        saveHostFile(
          kind,
          { accessToken, owner: state.configRepo!.owner, repo: state.configRepo!.repo },
          choice,
          guarded,
        ),
      catch: (cause) =>
        new VeloRemoteError({ message: cause instanceof Error ? cause.message : String(cause) }),
    });
    const key = kind === "usage" ? "usageHost" : "searchHost";
    yield* persistState((prev) =>
      generation !== authGeneration
        ? prev
        : {
            ...prev,
            [key]: newerHostChoice(prev[key], saved),
            ...(kind === "search" ? { searchHostSyncedFor: state.configRepo!.fullName } : {}),
            lastSyncError: null,
          },
    );
    return saved;
  });

  const saveHubRoutingPolicy: FleetProfileServiceShape["saveHubRoutingPolicy"] = Effect.fn(
    "FleetProfileService.saveHubRoutingPolicy",
  )(function* (policy) {
    const saveAuthGeneration = authGeneration;
    const accessToken = yield* getValidAccessToken();
    const state = yield* SubscriptionRef.get(stateRef);
    if (!accessToken || !state.configRepo || state.removedFromFleet) {
      return yield* new VeloRemoteError({
        message: "Sign in to GitHub and select a config repository first.",
      });
    }
    const repo = state.configRepo;
    const saved = yield* Effect.tryPromise({
      try: async () => {
        const guarded = guardedFetch(saveAuthGeneration);
        await verifyConfigRepo(accessToken, repo, guarded);
        return saveHubRoutingFile(
          { accessToken, owner: repo.owner, repo: repo.repo },
          policy,
          guarded,
        );
      },
      catch: (cause) =>
        new VeloRemoteError({ message: cause instanceof Error ? cause.message : String(cause) }),
    });
    yield* persistState((prev) => {
      if (
        authGeneration !== saveAuthGeneration ||
        prev.ownerGithubId !== state.ownerGithubId ||
        prev.configRepo?.fullName !== repo.fullName ||
        prev.removedFromFleet
      ) {
        return prev;
      }
      return {
        ...prev,
        hubRoutingPolicy: newerHubRoutingPolicy(prev.hubRoutingPolicy, saved),
        lastSyncError: null,
      };
    });
    return saved;
  });

  const removeEnvironment: FleetProfileServiceShape["removeEnvironment"] = Effect.fn(
    "FleetProfileService.removeEnvironment",
  )(function* (environmentId) {
    const generation = authGeneration;
    const accessToken = yield* getValidAccessToken();
    const state = yield* SubscriptionRef.get(stateRef);
    if (!accessToken || !state.configRepo) {
      return yield* new VeloRemoteError({
        message: "Sign in to GitHub and select a config repository first.",
      });
    }
    const target = state.environments.find((entry) => entry.environmentId === environmentId);
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const label =
      target?.label ??
      (environmentId === localEnvironmentId
        ? NodeOS.hostname()
            .replace(/\.local$/i, "")
            .trim() || "Velo Mac"
        : null);
    const marker: VeloRemovedEnvironment = {
      version: 1,
      environmentId,
      label,
      removedAt: nowIso,
      removedBy: localEnvironmentId,
    };
    const repo = state.configRepo;
    const guarded = guardedFetch(generation);
    yield* Effect.tryPromise({
      try: async () => {
        await verifyConfigRepo(accessToken, repo, guarded);
        await writeRemovalMarkerInRepo({ ...repo, accessToken, marker }, guarded);
      },
      catch: remoteError,
    });
    const current = yield* applyRemovals(generation, [marker]);
    if (current === null) return yield* status();
    yield* Effect.tryPromise({
      try: () =>
        deletePublishedEnvironmentInRepo(
          { ...repo, accessToken, environmentId, label },
          guardedFetch(current),
        ),
      catch: remoteError,
    });
    if (environmentId === localEnvironmentId) return yield* status();
    // Re-sync so automatic search host re-picks immediately if the removed Mac was the host.
    return yield* syncNow().pipe(Effect.catch(() => status()));
  });

  const rejoinFleet: FleetProfileServiceShape["rejoinFleet"] = Effect.fn(
    "FleetProfileService.rejoinFleet",
  )(function* () {
    const generation = authGeneration;
    const accessToken = yield* getValidAccessToken();
    const state = yield* SubscriptionRef.get(stateRef);
    if (!accessToken || !state.configRepo) {
      return yield* new VeloRemoteError({
        message: "Sign in to GitHub and select a config repository first.",
      });
    }
    const repo = state.configRepo;
    const guarded = guardedFetch(generation);
    yield* Effect.tryPromise({
      try: async () => {
        await verifyConfigRepo(accessToken, repo, guarded);
        await clearRemovalMarkerInRepo(
          { ...repo, accessToken, environmentId: localEnvironmentId },
          guarded,
        );
      },
      catch: remoteError,
    });
    yield* persistState((prev) => {
      if (generation !== authGeneration) return prev;
      const nextProcessed = { ...prev.processedRemovals };
      delete nextProcessed[localEnvironmentId];
      return {
        ...prev,
        removedFromFleet: false,
        processedRemovals: nextProcessed,
        lastSyncError: null,
      };
    });
    return yield* syncNow();
  });

  const signOut: FleetProfileServiceShape["signOut"] = Effect.fn("FleetProfileService.signOut")(
    function* () {
      const state = yield* SubscriptionRef.get(stateRef);
      endAuthGeneration();
      destinationVerified = false;
      const generation = authGeneration;
      tokenVersion++;
      // D1: sign-out removes this Mac from the fleet before clearing local credentials.
      // Never block sign-out on an in-flight token refresh: use the current token if available.
      if (state.configRepo !== null && !state.removedFromFleet) {
        const stored = yield* readStoredTokens();
        const now = yield* Clock.currentTimeMillis;
        const accessToken =
          stored === null
            ? null
            : stored.expiresAtEpochMs === null ||
                stored.expiresAtEpochMs - now >= TOKEN_REFRESH_MARGIN_MS
              ? stored.accessToken
              : yield* refreshLock
                  .withPermitsIfAvailable(1)(
                    Effect.gen(function* () {
                      if (!stored.refreshToken || !state.githubClientId) return stored.accessToken;
                      const refreshed = yield* Effect.tryPromise({
                        try: () =>
                          refreshGitHubDeviceTokens({
                            clientId: state.githubClientId!,
                            refreshToken: stored.refreshToken!,
                          }),
                        catch: () => null,
                      });
                      return refreshed?.accessToken ?? stored.accessToken;
                    }),
                  )
                  .pipe(
                    Effect.map(Option.getOrNull),
                    Effect.orElseSucceed(() => null),
                  );
        if (accessToken) {
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const label =
            NodeOS.hostname()
              .replace(/\.local$/i, "")
              .trim() || "Velo Mac";
          yield* Effect.tryPromise({
            try: async () => {
              const guarded = guardedFetch(generation);
              await verifyConfigRepo(accessToken, state.configRepo!, guarded);
              await removeEnvironmentFromRepo(
                {
                  accessToken,
                  owner: state.configRepo!.owner,
                  repo: state.configRepo!.repo,
                  marker: {
                    version: 1,
                    environmentId: localEnvironmentId,
                    label,
                    removedAt: nowIso,
                    removedBy: localEnvironmentId,
                  },
                },
                guarded,
              );
            },
            catch: () => undefined,
          }).pipe(Effect.ignore);
        }
      }
      yield* unlinkOutboundPeers(state.environments.map((entry) => entry.environmentId));
      yield* revokeInboundFleetCredentials();
      yield* secretStore.remove(VELO_GITHUB_AUTH_SECRET_NAME).pipe(Effect.ignore);
      yield* secretStore.remove(LEGACY_GITHUB_AUTH_SECRET_NAME).pipe(Effect.ignore);
      tokenVersion += 1;
      autoLinkStatuses = [];
      const next = yield* persistState((prev) => ({
        ...prev,
        usageHost: null,
        searchHost: null,
        hubRoutingPolicy: null,
        ownerGithubId: null,
        ownerLogin: null,
        configRepo: null,
        availableRepos: [],
        lastSyncedAt: null,
        lastSyncError: null,
        environments: [],
        searchHostSyncedFor: null,
        removedFromFleet: false,
        processedRemovals: {},
      }));
      endAuthGeneration();
      return toStatus(next, false);
    },
  );

  const exchange = Effect.fn("FleetProfileService.exchange")(function* (
    input: VeloProfileMintRemotePairingInput,
  ) {
    const generation = authGeneration;
    const accessToken = yield* getValidAccessToken();
    const state = yield* SubscriptionRef.get(stateRef);
    if (!accessToken || state.removedFromFleet || generation !== authGeneration) {
      return yield* new VeloRemoteError({
        message: "Sign in with GitHub first to connect to fleet environments.",
      });
    }
    if (
      input.expectedEnvironmentId &&
      !state.environments.some(
        (peer) =>
          peer.environmentId === input.expectedEnvironmentId &&
          peer.endpoints.some((endpoint) => endpoint.url === input.targetBaseUrl),
      )
    ) {
      yield* record({ stage: "membership", result: "stale" });
      return yield* new VeloRemoteError({ message: "This fleet address is no longer published." });
    }
    const response = yield* Effect.tryPromise({
      try: () =>
        exchangeGitHubTokenForRemotePairing(
          {
            targetBaseUrl: input.targetBaseUrl,
            githubAccessToken: accessToken,
            ...(input.clientLabel ? { clientLabel: input.clientLabel } : {}),
            ...(input.purpose ? { purpose: input.purpose } : {}),
            ...(input.access ? { access: input.access } : {}),
            ...(input.expectedEnvironmentId
              ? { expectedEnvironmentId: input.expectedEnvironmentId }
              : {}),
          },
          guardedFetch(generation),
        ),
      catch: (cause) =>
        // A Mac from before read-only feeds rejects the unknown purpose as a bad request.
        input.purpose === "feed" &&
        isFleetExchangeError(cause) &&
        cause.status === 400 &&
        cause.code === "invalid_request"
          ? new FeedPurposeUnsupported({ message: FEED_PURPOSE_UNSUPPORTED_MESSAGE })
          : new VeloRemoteError({
              message: cause instanceof Error ? cause.message : String(cause),
            }),
    });
    if (generation !== authGeneration)
      return yield* new VeloRemoteError({ message: OWNER_AUTH_CHANGED_MESSAGE });
    return response;
  });

  const mintRemotePairing: FleetProfileServiceShape["mintRemotePairing"] = Effect.fn(
    "FleetProfileService.mintRemotePairing",
  )(function* (input) {
    const response = yield* exchange(input).pipe(
      Effect.catchTags({
        FeedPurposeUnsupported: (error) =>
          Effect.fail(new VeloRemoteError({ message: error.message })),
      }),
    );
    return response;
  });

  const mintFeedCredential: FleetProfileServiceShape["mintFeedCredential"] = Effect.fn(
    "FleetProfileService.mintFeedCredential",
  )(function* (input) {
    const response = yield* exchange({ ...input, purpose: "feed" });
    return response;
  });

  const verifyOwnerToken: FleetProfileServiceShape["verifyOwnerToken"] = Effect.fn(
    "FleetProfileService.verifyOwnerToken",
  )(function* (githubAccessToken) {
    yield* observeRevocations;
    const state = yield* SubscriptionRef.get(stateRef);
    if (state.ownerGithubId === null || state.removedFromFleet) {
      return {
        ok: false as const,
        status: 403 as const,
        code: "owner_not_configured" as const,
        message: "This Velo environment has no GitHub owner signed in yet.",
      };
    }
    const expectedClientId = state.githubClientId?.trim() || null;
    if (!expectedClientId) {
      return {
        ok: false as const,
        status: 403 as const,
        code: "github_app_mismatch" as const,
        message:
          "This Mac's fleet GitHub app is not configured. Sign in again with the fleet's GitHub app.",
      };
    }
    const fence: OwnerAuthFence = { ownerGithubId: state.ownerGithubId, authGeneration };
    const userResult = yield* Effect.tryPromise({
      try: () => fetchGitHubUser(githubAccessToken),
      catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
    }).pipe(Effect.result);

    if (userResult._tag === "Failure") {
      return {
        ok: false as const,
        status: 401 as const,
        code: "invalid_github_token" as const,
        message: "GitHub rejected the supplied access token.",
      };
    }
    if (userResult.success.id !== fence.ownerGithubId) {
      return {
        ok: false as const,
        status: 403 as const,
        code: "github_user_mismatch" as const,
        message: "Signed-in GitHub user does not match this environment's owner.",
      };
    }
    if (userResult.success.oauthClientId !== expectedClientId) {
      return {
        ok: false as const,
        status: 403 as const,
        code: "github_app_mismatch" as const,
        message:
          userResult.success.oauthClientId !== null
            ? "This token was issued by a different GitHub app. Sign in again with the fleet's GitHub app."
            : "Only tokens from this fleet's GitHub app are accepted. Sign in again with the fleet's GitHub app.",
      };
    }
    if (!(yield* fenceHolds(fence))) {
      return {
        ok: false as const,
        status: 403 as const,
        code: "owner_changed" as const,
        message: OWNER_AUTH_CHANGED_MESSAGE,
      };
    }
    return {
      ok: true as const,
      ownerGithubId: userResult.success.id,
      ownerLogin: userResult.success.login,
      fence,
    };
  });

  const getFleetSettingsContext = Effect.fn("FleetProfileService.getFleetSettingsContext")(
    function* () {
      const generationBefore = authGeneration;
      const accessToken = yield* getValidAccessToken().pipe(Effect.orElseSucceed(() => null));
      // Re-read state AFTER token refresh and discard token if authGeneration changed mid-refresh.
      const state = yield* SubscriptionRef.get(stateRef);
      const validToken =
        authGeneration === generationBefore && destinationVerified ? accessToken : null;
      const fleetConnected =
        state.ownerGithubId !== null && state.configRepo !== null && !state.removedFromFleet;
      return {
        localEnvironmentId,
        fleetConnected,
        writable: fleetConnected && validToken !== null,
        removedFromFleet: state.removedFromFleet,
        configRepo: state.configRepo,
        accessToken: fleetConnected ? validToken : null,
        fence:
          state.ownerGithubId !== null
            ? { ownerGithubId: state.ownerGithubId, authGeneration }
            : null,
        environments: fleetConnected ? state.environments : [],
      } satisfies FleetSettingsAuthContext;
    },
  );

  const codexAccounts: FleetProfileServiceShape["codexAccounts"] = Effect.fn(
    "FleetProfileService.codexAccounts",
  )(function* (action, list) {
    const ctx = yield* getFleetSettingsContext();
    if (!ctx.fleetConnected && !action) return { accounts: [], machines: [], destination: null };
    const { configRepo, accessToken, fence } = ctx;
    const stale = new VeloRemoteError({
      message: "Refresh the fleet before editing Codex accounts.",
    });
    if (!configRepo || !accessToken || !fence || !ctx.writable) return yield* stale;
    const destination = [fence.ownerGithubId, configRepo.repositoryId, configRepo.fullName].join(
      ":",
    );
    const machines = ctx.environments.map(({ environmentId, label }) => ({ environmentId, label }));
    if (
      action &&
      (action.destination !== destination ||
        action.targets.some(
          (target) =>
            !machines.some((machine) => machine.environmentId === target.environmentId) &&
            !(
              action.action === "update" &&
              action.previous.targets.some(
                (prior) =>
                  prior.environmentId === target.environmentId &&
                  prior.sourceId === target.sourceId,
              )
            ),
        ))
    )
      return yield* stale;

    let change: CodexRosterChange | undefined;
    if (action) {
      const savedAt = DateTime.formatIso(yield* DateTime.now);
      if (action.action === "enroll") {
        if (!list) return yield* stale;
        const snapshot = yield* list({ sourceId: action.sourceId }).pipe(
          Effect.mapError(() => stale),
        );
        const account = snapshot.accounts.find(
          (entry) =>
            entry.provider === "codex" &&
            entry.id === action.accountId &&
            entry.revision === action.revision,
        );
        if (
          snapshot.hubRevision !== action.hubRevision ||
          !account?.configurable ||
          account.error ||
          !isCodexFleetIdentity(codexIdentity(account))
        )
          return yield* stale;
        change = {
          identity: codexIdentity(account),
          previous: null,
          targets: action.targets,
          savedAt,
        };
      } else {
        change = {
          identity: action.previous,
          previous: action.previous,
          targets: action.targets,
          savedAt,
        };
      }
    }
    if (!(yield* validateSettingsAccess(ctx))) return yield* stale;
    const accounts = yield* Effect.tryPromise({
      try: () =>
        syncCodexAccounts(
          { owner: configRepo.owner, repo: configRepo.repo, accessToken },
          guardedFetch(fence.authGeneration),
          change,
        ),
      catch: () =>
        new VeloRemoteError({
          message: "Could not sync Codex accounts. Refresh and check the private fleet repository.",
        }),
    });
    if (!(yield* fenceHolds(fence))) return yield* stale;
    return { accounts, destination, machines };
  });

  return FleetProfileService.of({
    status,
    startDeviceAuth,
    pollDeviceAuth,
    configure,
    syncNow,
    signOut,
    removeEnvironment,
    rejoinFleet,
    fleetChanges: SubscriptionRef.changes(stateRef).pipe(
      Stream.mapEffect((state) =>
        readStoredTokens().pipe(Effect.map((tokens) => toStatus(state, tokens !== null))),
      ),
    ),
    reportAutoLinkStatuses: Effect.fn("FleetProfileService.reportAutoLinkStatuses")(
      function* (statuses) {
        yield* Effect.sync(() => {
          autoLinkStatuses = [...statuses];
        });
      },
    ),
    mintRemotePairing,
    verifyOwnerToken,
    checkAuthFence: fenceHolds,
    issueFeedToken: Effect.fn("FleetProfileService.issueFeedToken")(function* (fence) {
      const nowMs = yield* Clock.currentTimeMillis;
      yield* observeRevocations;
      // Check the owner/generation fence and insert the token in one synchronous step so no
      // concurrent revocation can interleave between validation and insertion.
      const issued = yield* SubscriptionRef.get(stateRef).pipe(
        Effect.map((state) =>
          !state.removedFromFleet &&
          state.ownerGithubId === fence.ownerGithubId &&
          authGeneration === fence.authGeneration
            ? feedTokens.issue(nowMs, authGeneration)
            : null,
        ),
      );
      if (issued === null) {
        return yield* new OwnerAuthChanged({ message: OWNER_AUTH_CHANGED_MESSAGE });
      }
      return {
        token: issued.token,
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(issued.expiresAtMs)),
      };
    }),
    verifyFeedToken: Effect.fn("FleetProfileService.verifyFeedToken")(function* (token: string) {
      const nowMs = yield* Clock.currentTimeMillis;
      yield* observeRevocations;
      return yield* SubscriptionRef.get(stateRef).pipe(
        Effect.map(
          (state) =>
            !state.removedFromFleet &&
            state.ownerGithubId !== null &&
            feedTokens.verify(token, nowMs, authGeneration),
        ),
      );
    }),
    setUsageHost: Effect.fn("FleetProfileService.setUsageHost")(function* (environmentId) {
      return yield* setHost("usage", environmentId);
    }),
    setSearchHost: Effect.fn("FleetProfileService.setSearchHost")(function* (environmentId) {
      return yield* setHost("search", environmentId);
    }),
    searchHostView: Effect.gen(function* () {
      const tokens = yield* readStoredTokens();
      const state = yield* SubscriptionRef.get(stateRef);
      const generation = authGeneration;
      const signedIn =
        tokens !== null &&
        state.ownerGithubId !== null &&
        state.configRepo !== null &&
        !state.removedFromFleet;
      const fleetKnown = signedIn && state.lastSyncedAt !== null;
      return {
        generation,
        isCurrent: () => authGeneration === generation,
        departed:
          state.removedFromFleet ||
          state.ownerGithubId === null ||
          !state.configRepo ||
          !state.lastSyncedAt,
        localEnvironmentId,
        searchHost: signedIn ? state.searchHost : null,
        fleetKnown,
        searchHostKnown:
          fleetKnown && state.searchHostSyncedFor === (state.configRepo?.fullName ?? null),
        environments: signedIn ? state.environments : [],
      };
    }),
    mintFeedCredential,
    usageHostState: SubscriptionRef.get(stateRef).pipe(
      Effect.zipWith(readStoredTokens(), (state, tokens) =>
        usageHostReport(state, tokens !== null),
      ),
    ),
    usageHostChanges: SubscriptionRef.changes(stateRef).pipe(
      Stream.mapEffect((state) =>
        readStoredTokens().pipe(Effect.map((tokens) => usageHostReport(state, tokens !== null))),
      ),
      Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
    ),
    hubRoutingState: SubscriptionRef.get(stateRef).pipe(
      Effect.flatMap((state) =>
        readStoredTokens().pipe(
          Effect.map((tokens): HubRoutingFleetReport => {
            const fleetConnected =
              state.ownerGithubId !== null && state.configRepo !== null && !state.removedFromFleet;
            return {
              policy: fleetConnected ? state.hubRoutingPolicy : null,
              fleetConnected,
              writable: fleetConnected && tokens !== null,
            };
          }),
        ),
      ),
    ),
    hubRoutingChanges: SubscriptionRef.changes(stateRef).pipe(
      Stream.mapEffect((state) =>
        readStoredTokens().pipe(
          Effect.map((tokens): HubRoutingFleetReport => {
            const fleetConnected =
              state.ownerGithubId !== null && state.configRepo !== null && !state.removedFromFleet;
            return {
              policy: fleetConnected ? state.hubRoutingPolicy : null,
              fleetConnected,
              writable: fleetConnected && tokens !== null,
            };
          }),
        ),
      ),
      Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
    ),
    saveHubRoutingPolicy,
    validateSettingsAccess,
    codexAccounts,
    getFleetSettingsContext,
    getFleetSettingsState: Effect.fn("FleetProfileService.getFleetSettingsState")(function* () {
      const tokens = yield* readStoredTokens();
      const state = yield* SubscriptionRef.get(stateRef);
      const fleetConnected =
        state.ownerGithubId !== null && state.configRepo !== null && !state.removedFromFleet;
      return {
        localEnvironmentId,
        fleetConnected,
        writable: fleetConnected && tokens !== null && destinationVerified,
        removedFromFleet: state.removedFromFleet,
        configRepo: state.configRepo,
        accessToken: null,
        fence:
          state.ownerGithubId !== null
            ? { ownerGithubId: state.ownerGithubId, authGeneration }
            : null,
        environments: fleetConnected ? state.environments : [],
      } satisfies FleetSettingsAuthContext;
    }),
  });
});

export const layer = Layer.effect(FleetProfileService, make());
