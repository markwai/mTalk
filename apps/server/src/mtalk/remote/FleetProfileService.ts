// @effect-diagnostics-next-line nodeBuiltinImport:off -- Profile metadata cache lives in ~/.mtalk/userdata/.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Path join for profile cache JSON.
import * as NodePath from "node:path";

import {
  MtalkRemoteError,
  type MtalkConfigRepoRef,
  type MtalkFleetAuthExchangeResponse,
  type MtalkFleetAutoLinkStatus,
  type MtalkProfileConfigureInput,
  type MtalkProfileMintRemotePairingInput,
  type MtalkProfilePollDeviceAuthInput,
  type MtalkProfilePollDeviceAuthResult,
  type MtalkProfileStartDeviceAuthInput,
  type MtalkProfileStartDeviceAuthResult,
  type MtalkProfileStatus,
  type MtalkPublishedEndpoint,
  type MtalkPublishedEnvironment,
} from "@t3tools/contracts";
import {
  clearRemovalMarkerInRepo,
  DEFAULT_MTALK_CONFIG_REPO_NAME,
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
} from "@t3tools/shared/mtalk/githubApp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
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
import * as DirectEndpoints from "../../environment/DirectEndpoints.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { PEER_LINK_PAIRING_SUBJECT_PREFIX } from "../../persistence/AuthPairingLinks.ts";
import * as CloudflareTunnelService from "./CloudflareTunnelService.ts";
import { readBundledBuildInfo } from "./MtalkUpdateService.ts";
import { FeedTokenStore } from "./feedTokens.ts";

export const MTALK_GITHUB_AUTH_SECRET_NAME = "mtalk-github-auth";
const isFleetExchangeError = Schema.is(FleetExchangeError);
const MTALK_PROFILE_FILENAME = "mtalk-profile.json";
const PROFILE_SYNC_INTERVAL = Duration.minutes(5);
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

interface PersistedMtalkProfileState {
  readonly usageHost: UsageHostChoice | null;
  readonly searchHost: FleetSearchHostChoice | null;
  readonly hubRoutingPolicy: HubRoutingPolicy | null;
  readonly githubClientId: string | null;
  readonly githubAppSlug: string | null;
  readonly ownerGithubId: number | null;
  readonly ownerLogin: string | null;
  readonly configRepo: MtalkConfigRepoRef | null;
  readonly availableRepos: ReadonlyArray<MtalkConfigRepoRef>;
  readonly requireDeviceApproval: boolean;
  readonly lastSyncedAt: string | null;
  readonly lastSyncError: string | null;
  readonly environments: ReadonlyArray<MtalkPublishedEnvironment>;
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

const DEFAULT_PROFILE_STATE = (): PersistedMtalkProfileState => ({
  usageHost: null,
  searchHost: null,
  hubRoutingPolicy: null,
  githubClientId:
    process.env.MTALK_GITHUB_CLIENT_ID?.trim() || readBundledBuildInfo().githubClientId || null,
  githubAppSlug: process.env.MTALK_GITHUB_APP_SLUG?.trim() || null,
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

function readProfileStateSync(profilePath: string): PersistedMtalkProfileState {
  const defaults = DEFAULT_PROFILE_STATE();
  try {
    if (!NodeFS.existsSync(profilePath)) return defaults;
    const raw = JSON.parse(
      NodeFS.readFileSync(profilePath, "utf8"),
    ) as Partial<PersistedMtalkProfileState>;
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

function writeProfileStateSync(profilePath: string, state: PersistedMtalkProfileState): void {
  NodeFS.mkdirSync(NodePath.dirname(profilePath), { recursive: true });
  NodeFS.writeFileSync(profilePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function pickDefaultConfigRepo(
  repos: ReadonlyArray<MtalkConfigRepoRef>,
  previous: MtalkConfigRepoRef | null,
): MtalkConfigRepoRef | null {
  if (previous) {
    const match = repos.find((r) => r.fullName === previous.fullName);
    if (match) return match;
  }
  const exact = repos.find((r) => r.repo.toLowerCase() === DEFAULT_MTALK_CONFIG_REPO_NAME);
  if (exact) return exact;
  if (repos.length === 1) return repos[0]!;
  return repos[0] ?? null;
}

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

/** The Mac runs an mTalk from before read-only feeds, so it refused the `feed` exchange. */
export class FeedPurposeUnsupported extends Schema.TaggedError<FeedPurposeUnsupported>()(
  "FeedPurposeUnsupported",
  { message: Schema.String },
) {}

export const FEED_PURPOSE_UNSUPPORTED_MESSAGE =
  "Update mTalk on this Mac to enable read-only fleet feeds.";

/** What the fleet mirror needs from the profile: who is the search host and where each Mac is. */
export interface FleetSearchHostView {
  readonly localEnvironmentId: EnvironmentId;
  readonly searchHost: FleetSearchHostChoice | null;
  /** False until a signed-in sync has read the fleet list at least once. */
  readonly fleetKnown: boolean;
  /** False until a sync has read `search-host.json` from the current config repo. */
  readonly searchHostKnown: boolean;
  readonly environments: ReadonlyArray<MtalkPublishedEnvironment>;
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
  readonly configRepo: MtalkConfigRepoRef | null;
  readonly accessToken: string | null;
  readonly fence: OwnerAuthFence | null;
  readonly environments: ReadonlyArray<MtalkPublishedEnvironment>;
}

export interface FleetProfileServiceShape {
  readonly usageHostState: Effect.Effect<UsageHostReport>;
  readonly usageHostChanges: Stream.Stream<UsageHostReport>;
  readonly hubRoutingState: Effect.Effect<HubRoutingFleetReport>;
  readonly hubRoutingChanges: Stream.Stream<HubRoutingFleetReport>;
  readonly saveHubRoutingPolicy: (
    policy: HubRoutingPolicy,
  ) => Effect.Effect<HubRoutingPolicy, MtalkRemoteError>;
  readonly getFleetSettingsContext?: () => Effect.Effect<FleetSettingsAuthContext>;
  /** Non-refreshing read of profile state for read-only snapshot building. */
  readonly getFleetSettingsState?: () => Effect.Effect<FleetSettingsAuthContext>;
  readonly setUsageHost: (
    environmentId: EnvironmentId | null,
  ) => Effect.Effect<UsageHostChoice, MtalkRemoteError>;
  readonly setSearchHost: (
    environmentId: EnvironmentId | null,
  ) => Effect.Effect<FleetSearchHostChoice, MtalkRemoteError>;
  readonly searchHostView: Effect.Effect<FleetSearchHostView>;
  /** Asks another fleet Mac for a token that only its fleet feed route accepts. */
  readonly mintFeedCredential: (input: {
    readonly targetBaseUrl: string;
    readonly expectedEnvironmentId: EnvironmentId;
  }) => Effect.Effect<MtalkFleetAuthExchangeResponse, MtalkRemoteError | FeedPurposeUnsupported>;
  readonly status: () => Effect.Effect<MtalkProfileStatus, MtalkRemoteError>;
  readonly startDeviceAuth: (
    input: MtalkProfileStartDeviceAuthInput,
  ) => Effect.Effect<MtalkProfileStartDeviceAuthResult, MtalkRemoteError>;
  readonly pollDeviceAuth: (
    input: MtalkProfilePollDeviceAuthInput,
  ) => Effect.Effect<MtalkProfilePollDeviceAuthResult, MtalkRemoteError>;
  readonly configure: (
    input: MtalkProfileConfigureInput,
  ) => Effect.Effect<MtalkProfileStatus, MtalkRemoteError>;
  readonly syncNow: () => Effect.Effect<MtalkProfileStatus, MtalkRemoteError>;
  readonly signOut: () => Effect.Effect<MtalkProfileStatus, MtalkRemoteError>;
  readonly removeEnvironment: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<MtalkProfileStatus, MtalkRemoteError>;
  readonly rejoinFleet: () => Effect.Effect<MtalkProfileStatus, MtalkRemoteError>;
  readonly fleetChanges: Stream.Stream<MtalkProfileStatus>;
  readonly reportAutoLinkStatuses: (
    statuses: ReadonlyArray<MtalkFleetAutoLinkStatus>,
  ) => Effect.Effect<void>;
  readonly mintRemotePairing: (
    input: MtalkProfileMintRemotePairingInput,
  ) => Effect.Effect<MtalkFleetAuthExchangeResponse, MtalkRemoteError>;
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
>()("t3/mtalk/remote/FleetProfileService") {}

const make = Effect.fn("FleetProfileService.make")(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const directEndpoints = yield* DirectEndpoints.DirectEndpoints;
  const tunnelService = yield* CloudflareTunnelService.CloudflareTunnelService;
  const environmentAuth = yield* Effect.serviceOption(EnvironmentAuth.EnvironmentAuth);
  const peerLinks = yield* Effect.serviceOption(PeerLinks.PeerLinks);

  const localEnvironmentId = yield* serverEnvironment.getEnvironmentId;
  const profilePath = NodePath.join(serverConfig.stateDir, MTALK_PROFILE_FILENAME);
  const stateRef = yield* SubscriptionRef.make<PersistedMtalkProfileState>(
    readProfileStateSync(profilePath),
  );
  // Kept outside stateRef so reconciler status updates never re-trigger fleetChanges.
  let autoLinkStatuses: ReadonlyArray<MtalkFleetAutoLinkStatus> = [];
  const feedTokens = new FeedTokenStore();
  const refreshLock = yield* Semaphore.make(1);
  let authGeneration = 0;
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

  const persistState = (
    updater: (prev: PersistedMtalkProfileState) => PersistedMtalkProfileState,
  ) =>
    SubscriptionRef.modify(stateRef, (prev) => {
      const next = updater(prev);
      // Feed tokens and exchange fences belong to the previous owner / GitHub app sign-in.
      if (
        next.ownerGithubId !== prev.ownerGithubId ||
        next.githubClientId !== prev.githubClientId
      ) {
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
          state.ownerGithubId === fence.ownerGithubId && authGeneration === fence.authGeneration,
      ),
    );

  const readStoredTokens = (): Effect.Effect<GitHubAuthTokens | null> =>
    secretStore.get(MTALK_GITHUB_AUTH_SECRET_NAME).pipe(
      Effect.map((opt) => (Option.isSome(opt) ? parseStoredTokensBytes(opt.value) : null)),
      Effect.orElseSucceed(() => null),
    );

  const saveStoredTokens = (tokens: GitHubAuthTokens) =>
    secretStore.set(MTALK_GITHUB_AUTH_SECRET_NAME, encodeStoredTokensBytes(tokens)).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          tokenVersion += 1;
        }),
      ),
      Effect.mapError(
        (err) => new MtalkRemoteError({ message: `Failed to store GitHub auth: ${err.message}` }),
      ),
    );

  const getValidAccessToken = Effect.fn("FleetProfileService.getValidAccessToken")(function* () {
    return yield* refreshLock.withPermits(1)(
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
        const startGeneration = authGeneration;
        const startTokenVersion = tokenVersion;
        const refreshed = yield* Effect.tryPromise({
          try: () =>
            refreshGitHubDeviceTokens({
              clientId: state.githubClientId!,
              refreshToken: tokens.refreshToken!,
            }),
          catch: (cause) =>
            new MtalkRemoteError({
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        });
        // Do not overwrite tokens if sign-out or another sign-in ran while refresh was in flight.
        if (authGeneration !== startGeneration || tokenVersion !== startTokenVersion) {
          const latest = yield* readStoredTokens();
          return latest?.accessToken ?? null;
        }
        yield* saveStoredTokens(refreshed);
        return refreshed.accessToken;
      }),
    );
  });

  const toStatus = (state: PersistedMtalkProfileState, hasToken: boolean): MtalkProfileStatus => ({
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
   * D6 revocation: ends every fleet feed token, bumps the exchange fence, and revokes every
   * inbound peer-link session (including links made before this build) plus unspent peer-link
   * pairing codes.
   */
  const revokeInboundFleetCredentials = Effect.fn(
    "FleetProfileService.revokeInboundFleetCredentials",
  )(function* () {
    endAuthGeneration();
    if (Option.isNone(environmentAuth)) return;
    const auth = environmentAuth.value;
    const activeSessions = yield* auth
      .listSessions()
      .pipe(Effect.catchCause(() => Effect.succeed([])));
    for (const session of activeSessions) {
      if (
        session.subject === "mcp-client" &&
        typeof session.client.label === "string" &&
        session.client.label.startsWith(PeerLinks.LINK_CLIENT_NAME_PREFIX)
      ) {
        yield* auth.revokeSession(session.sessionId).pipe(Effect.ignoreCause({ log: false }));
      }
    }
    const activeLinks = yield* auth
      .listPairingLinks()
      .pipe(Effect.catchCause(() => Effect.succeed([])));
    for (const link of activeLinks) {
      if (link.subject.startsWith(PEER_LINK_PAIRING_SUBJECT_PREFIX)) {
        yield* auth.revokePairingLink(link.id).pipe(Effect.ignoreCause({ log: false }));
      }
    }
  });

  const unlinkOutboundPeers = (environmentIds: ReadonlyArray<EnvironmentId>) =>
    Option.match(peerLinks, {
      onNone: () => Effect.void,
      onSome: (links) =>
        Effect.forEach(
          environmentIds.filter((id) => id !== localEnvironmentId),
          (environmentId) => links.unlink(environmentId).pipe(Effect.ignoreCause({ log: false })),
          { discard: true },
        ),
    });

  const usageHostReport = (
    state: PersistedMtalkProfileState,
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
    function* (): Effect.fn.Return<ReadonlyArray<MtalkPublishedEndpoint>> {
      const endpoints: MtalkPublishedEndpoint[] = [];
      const seen = new Set<string>();
      const pushUnique = (kind: MtalkPublishedEndpoint["kind"], rawUrl: string) => {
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

  const syncNow: FleetProfileServiceShape["syncNow"] = Effect.fn("FleetProfileService.syncNow")(
    function* () {
      const accessToken = yield* getValidAccessToken();
      const state = yield* SubscriptionRef.get(stateRef);
      if (!accessToken || state.ownerGithubId === null || state.ownerLogin === null) {
        return toStatus(state, false);
      }

      const localEndpoints = yield* collectLocalEndpoints();
      const platform = yield* HostProcess.Platform;
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const syncAuthGeneration = authGeneration;
      const synced = yield* Effect.tryPromise({
        try: async () => {
          const repos = await discoverInstalledConfigRepos(accessToken);
          const selectedRepo = pickDefaultConfigRepo(repos, state.configRepo);
          if (!selectedRepo) {
            return {
              repos,
              selectedRepo: null,
              environments: state.environments,
              error:
                "No repository is installed for this GitHub App yet. Create a private mtalk-config repo and install the GitHub App on it.",
            };
          }
          const label =
            NodeOS.hostname()
              .replace(/\.local$/i, "")
              .trim() || "mTalk Mac";
          const repoRef = { accessToken, owner: selectedRepo.owner, repo: selectedRepo.repo };

          // Read removal markers before publishing so a removed Mac never resurrects itself.
          const beforePublish = await listFleetRepoDirectory(repoRef);
          let localRemoved =
            state.removedFromFleet ||
            beforePublish.removed.some((entry) => entry.environmentId === localEnvironmentId);

          if (localRemoved) {
            if (beforePublish.rawEnvironmentIds.has(localEnvironmentId)) {
              await deletePublishedEnvironmentInRepo({
                ...repoRef,
                environmentId: localEnvironmentId,
                label,
              });
            }
          } else {
            await upsertProfileAndEnvironmentInRepo({
              ...repoRef,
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
                endpoints: localEndpoints,
                updatedAt: nowIso,
                autoLink: true,
              },
            });
          }

          let directory = await listFleetRepoDirectory(repoRef);
          if (
            !localRemoved &&
            directory.removed.some((entry) => entry.environmentId === localEnvironmentId)
          ) {
            // Another device wrote a removal marker while our upsert was in flight.
            localRemoved = true;
            if (directory.rawEnvironmentIds.has(localEnvironmentId)) {
              await deletePublishedEnvironmentInRepo({
                ...repoRef,
                environmentId: localEnvironmentId,
                label,
              });
              directory = await listFleetRepoDirectory(repoRef);
            }
          }

          const [usageHost, initialSearchHost, hubRoutingPolicy] = await Promise.all([
            readHostFile("usage", repoRef),
            readHostFile("search", repoRef),
            readHubRoutingFile(repoRef),
          ]);
          let searchHost = initialSearchHost;

          const needsAutomaticSearchHost = (current: FleetSearchHostChoice | null) =>
            current === null ||
            current.environmentId === null ||
            (current.automatic === true &&
              !directory.environments.some(
                (entry) =>
                  entry.environmentId === current.environmentId &&
                  isEligibleAutomaticSearchHost(entry),
              ));

          if (!localRemoved && needsAutomaticSearchHost(searchHost)) {
            const autoPick = pickAutomaticSearchHost(directory.environments);
            if (autoPick !== null) {
              searchHost = await saveHostFile(
                "search",
                repoRef,
                usageHostRecord(autoPick.environmentId, autoPick.label, nowIso, true),
                fetch,
                { shouldReplace: needsAutomaticSearchHost },
              );
            } else if (
              searchHost !== null &&
              searchHost.automatic === true &&
              searchHost.environmentId !== null
            ) {
              searchHost = await saveHostFile(
                "search",
                repoRef,
                usageHostRecord(null, null, nowIso, true),
                fetch,
                { shouldReplace: needsAutomaticSearchHost },
              );
            }
          }

          return {
            repos,
            selectedRepo,
            environments: directory.environments,
            removed: directory.removed,
            localRemoved,
            usageHost,
            searchHost,
            hubRoutingPolicy,
            error: null,
          };
        },
        catch: (cause) =>
          new MtalkRemoteError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      }).pipe(
        Effect.tapError((err) =>
          persistState((prev) => ({
            ...prev,
            lastSyncError: err.message,
          })),
        ),
      );

      // If sign-out or another account sign-in ran while sync was waiting on GitHub, drop stale data.
      const currentAfterGitHub = yield* SubscriptionRef.get(stateRef);
      if (
        authGeneration !== syncAuthGeneration ||
        currentAfterGitHub.ownerGithubId !== state.ownerGithubId
      ) {
        const stillSignedIn =
          currentAfterGitHub.ownerGithubId !== null && (yield* readStoredTokens()) !== null;
        return toStatus(currentAfterGitHub, stillSignedIn);
      }

      const sameRepo = state.configRepo?.fullName === synced.selectedRepo?.fullName;
      const prevProcessed = sameRepo ? state.processedRemovals : {};
      const removedEntries = synced.removed ?? [];
      const newlyRemovedIds = removedEntries
        .filter((entry) => prevProcessed[entry.environmentId] !== entry.removedAt)
        .map((entry) => entry.environmentId);
      const localRemoved = synced.localRemoved === true;

      if (newlyRemovedIds.length > 0 || (localRemoved && !state.removedFromFleet)) {
        yield* revokeInboundFleetCredentials();
        if (localRemoved) {
          yield* unlinkOutboundPeers([
            ...state.environments.map((entry) => entry.environmentId),
            ...synced.environments.map((entry) => entry.environmentId),
          ]);
        } else {
          yield* unlinkOutboundPeers(newlyRemovedIds);
        }
      }

      const nextProcessedRemovals = Object.fromEntries(
        removedEntries.map((entry) => [entry.environmentId, entry.removedAt]),
      );

      const postRevokeGeneration = authGeneration;
      const next = yield* persistState((prev) => {
        if (authGeneration !== postRevokeGeneration || prev.ownerGithubId !== state.ownerGithubId) {
          return prev;
        }
        const prevSameRepo = prev.configRepo?.fullName === synced.selectedRepo?.fullName;
        if (synced.selectedRepo === null) {
          return {
            ...prev,
            availableRepos: synced.repos,
            configRepo: null,
            lastSyncError: synced.error,
          };
        }
        return {
          ...prev,
          availableRepos: synced.repos,
          configRepo: synced.selectedRepo,
          environments: synced.environments,
          usageHost: newerHostChoice(
            prevSameRepo ? prev.usageHost : null,
            synced.usageHost ?? null,
          ),
          searchHost: newerHostChoice(
            prevSameRepo ? prev.searchHost : null,
            synced.searchHost ?? null,
          ),
          hubRoutingPolicy: newerHubRoutingPolicy(
            prevSameRepo ? prev.hubRoutingPolicy : null,
            synced.hubRoutingPolicy ?? null,
          ),
          searchHostSyncedFor: synced.selectedRepo.fullName,
          removedFromFleet: prev.removedFromFleet || localRemoved,
          processedRemovals: nextProcessedRemovals,
          lastSyncedAt: synced.error ? prev.lastSyncedAt : nowIso,
          lastSyncError: synced.error,
        };
      });
      const stillSignedIn = next.ownerGithubId !== null && (yield* readStoredTokens()) !== null;
      return toStatus(next, stillSignedIn);
    },
  );

  // Periodic background sync (every 5 minutes) when signed in.
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      const tokens = yield* readStoredTokens();
      if (!tokens) return;
      yield* syncNow().pipe(Effect.ignore);
    }).pipe(Effect.repeat(Schedule.spaced(PROFILE_SYNC_INTERVAL))),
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
      return yield* new MtalkRemoteError({
        message:
          "GitHub App Client ID is not configured. Enter your GitHub App Client ID (or set MTALK_GITHUB_CLIENT_ID) first.",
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
        new MtalkRemoteError({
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
      return yield* new MtalkRemoteError({
        message: "GitHub App Client ID is not configured.",
      });
    }
    const pollResult = yield* Effect.tryPromise({
      try: () => pollGitHubDeviceFlow({ clientId, deviceCode: input.deviceCode }),
      catch: (cause) =>
        new MtalkRemoteError({
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    if (pollResult.status !== "authorized") {
      return pollResult;
    }

    yield* saveStoredTokens(pollResult.tokens);
    const user = yield* Effect.tryPromise({
      try: () => fetchGitHubUser(pollResult.tokens.accessToken),
      catch: (cause) =>
        new MtalkRemoteError({
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    yield* persistState((prev) => ({
      ...prev,
      githubClientId: clientId,
      ownerGithubId: user.id,
      ownerLogin: user.login,
      removedFromFleet: false,
      lastSyncError: null,
    }));

    // Signing in again on a previously removed Mac clears its removal marker (row 4.5).
    yield* Effect.tryPromise({
      try: async () => {
        const repos = await discoverInstalledConfigRepos(pollResult.tokens.accessToken);
        const latest = state.configRepo;
        const selectedRepo = pickDefaultConfigRepo(repos, latest);
        if (!selectedRepo) return;
        await clearRemovalMarkerInRepo({
          accessToken: pollResult.tokens.accessToken,
          owner: selectedRepo.owner,
          repo: selectedRepo.repo,
          environmentId: localEnvironmentId,
        });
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
            : (prev.availableRepos.find((r) => r.fullName === input.configRepoFullName) ??
              prev.configRepo);
      const sameRepo = nextRepo?.fullName === prev.configRepo?.fullName;
      return {
        ...prev,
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
    const accessToken = yield* getValidAccessToken();
    let state = yield* SubscriptionRef.get(stateRef);
    if (!accessToken || !state.configRepo)
      return yield* new MtalkRemoteError({
        message: "Sign in to GitHub and select a config repository first.",
      });
    if (
      environmentId !== null &&
      !state.environments.some((entry) => entry.environmentId === environmentId)
    ) {
      yield* syncNow();
      state = yield* SubscriptionRef.get(stateRef);
    }
    const environment = state.environments.find((entry) => entry.environmentId === environmentId);
    if (environmentId !== null && !environment)
      return yield* new MtalkRemoteError({ message: "Sync the fleet before choosing this Mac." });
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
        ),
      catch: (cause) =>
        new MtalkRemoteError({ message: cause instanceof Error ? cause.message : String(cause) }),
    });
    const key = kind === "usage" ? "usageHost" : "searchHost";
    yield* persistState((prev) => ({
      ...prev,
      [key]: newerHostChoice(prev[key], saved),
      ...(kind === "search" ? { searchHostSyncedFor: state.configRepo!.fullName } : {}),
      lastSyncError: null,
    }));
    return saved;
  });

  const saveHubRoutingPolicy: FleetProfileServiceShape["saveHubRoutingPolicy"] = Effect.fn(
    "FleetProfileService.saveHubRoutingPolicy",
  )(function* (policy) {
    const saveAuthGeneration = authGeneration;
    const accessToken = yield* getValidAccessToken();
    const state = yield* SubscriptionRef.get(stateRef);
    if (!accessToken || !state.configRepo || state.removedFromFleet) {
      return yield* new MtalkRemoteError({
        message: "Sign in to GitHub and select a config repository first.",
      });
    }
    const repo = state.configRepo;
    const saved = yield* Effect.tryPromise({
      try: () => saveHubRoutingFile({ accessToken, owner: repo.owner, repo: repo.repo }, policy),
      catch: (cause) =>
        new MtalkRemoteError({ message: cause instanceof Error ? cause.message : String(cause) }),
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
    const accessToken = yield* getValidAccessToken();
    const state = yield* SubscriptionRef.get(stateRef);
    if (!accessToken || !state.configRepo) {
      return yield* new MtalkRemoteError({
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
            .trim() || "mTalk Mac"
        : null);
    yield* Effect.tryPromise({
      try: () =>
        removeEnvironmentFromRepo({
          accessToken,
          owner: state.configRepo!.owner,
          repo: state.configRepo!.repo,
          marker: {
            version: 1,
            environmentId,
            label,
            removedAt: nowIso,
            removedBy: localEnvironmentId,
          },
        }),
      catch: (cause) =>
        new MtalkRemoteError({
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });

    const isSelf = environmentId === localEnvironmentId;
    yield* revokeInboundFleetCredentials();
    if (isSelf) {
      yield* unlinkOutboundPeers(state.environments.map((entry) => entry.environmentId));
      const next = yield* persistState((prev) => ({
        ...prev,
        removedFromFleet: true,
        environments: prev.environments.filter((entry) => entry.environmentId !== environmentId),
        processedRemovals: { ...prev.processedRemovals, [environmentId]: nowIso },
        lastSyncError: null,
      }));
      return toStatus(next, true);
    }

    yield* unlinkOutboundPeers([environmentId]);
    yield* persistState((prev) => ({
      ...prev,
      environments: prev.environments.filter((entry) => entry.environmentId !== environmentId),
      processedRemovals: { ...prev.processedRemovals, [environmentId]: nowIso },
      lastSyncError: null,
    }));
    // Re-sync so automatic search host re-picks immediately if the removed Mac was the host.
    return yield* syncNow().pipe(Effect.catch(() => status()));
  });

  const rejoinFleet: FleetProfileServiceShape["rejoinFleet"] = Effect.fn(
    "FleetProfileService.rejoinFleet",
  )(function* () {
    const accessToken = yield* getValidAccessToken();
    const state = yield* SubscriptionRef.get(stateRef);
    if (!accessToken || !state.configRepo) {
      return yield* new MtalkRemoteError({
        message: "Sign in to GitHub and select a config repository first.",
      });
    }
    yield* Effect.tryPromise({
      try: () =>
        clearRemovalMarkerInRepo({
          accessToken,
          owner: state.configRepo!.owner,
          repo: state.configRepo!.repo,
          environmentId: localEnvironmentId,
        }),
      catch: (cause) =>
        new MtalkRemoteError({
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    yield* persistState((prev) => {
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
              .trim() || "mTalk Mac";
          yield* Effect.tryPromise({
            try: () =>
              removeEnvironmentFromRepo({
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
              }),
            catch: () => undefined,
          }).pipe(Effect.ignore);
        }
      }
      yield* unlinkOutboundPeers(state.environments.map((entry) => entry.environmentId));
      yield* revokeInboundFleetCredentials();
      yield* secretStore.remove(MTALK_GITHUB_AUTH_SECRET_NAME).pipe(Effect.ignore);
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
    input: MtalkProfileMintRemotePairingInput,
  ) {
    const accessToken = yield* getValidAccessToken();
    if (!accessToken) {
      return yield* new MtalkRemoteError({
        message: "Sign in with GitHub first to connect to fleet environments.",
      });
    }
    return yield* Effect.tryPromise({
      try: () =>
        exchangeGitHubTokenForRemotePairing({
          targetBaseUrl: input.targetBaseUrl,
          githubAccessToken: accessToken,
          ...(input.clientLabel ? { clientLabel: input.clientLabel } : {}),
          ...(input.purpose ? { purpose: input.purpose } : {}),
          ...(input.access ? { access: input.access } : {}),
          ...(input.expectedEnvironmentId
            ? { expectedEnvironmentId: input.expectedEnvironmentId }
            : {}),
        }),
      catch: (cause) =>
        // A Mac from before read-only feeds rejects the unknown purpose as a bad request.
        input.purpose === "feed" &&
        isFleetExchangeError(cause) &&
        cause.status === 400 &&
        cause.code === "invalid_request"
          ? new FeedPurposeUnsupported({ message: FEED_PURPOSE_UNSUPPORTED_MESSAGE })
          : new MtalkRemoteError({
              message: cause instanceof Error ? cause.message : String(cause),
            }),
    });
  });

  const checkAnsweredAs = (
    response: MtalkFleetAuthExchangeResponse,
    expectedEnvironmentId: EnvironmentId | undefined,
  ) =>
    expectedEnvironmentId !== undefined && response.environmentId !== expectedEnvironmentId
      ? Effect.fail(
          new MtalkRemoteError({
            message: `Endpoint answered as ${response.label} (${response.environmentId}), not the expected environment.`,
          }),
        )
      : Effect.succeed(response);

  const mintRemotePairing: FleetProfileServiceShape["mintRemotePairing"] = Effect.fn(
    "FleetProfileService.mintRemotePairing",
  )(function* (input) {
    const response = yield* exchange(input).pipe(
      Effect.catchTags({
        FeedPurposeUnsupported: (error) =>
          Effect.fail(new MtalkRemoteError({ message: error.message })),
      }),
    );
    return yield* checkAnsweredAs(response, input.expectedEnvironmentId);
  });

  const mintFeedCredential: FleetProfileServiceShape["mintFeedCredential"] = Effect.fn(
    "FleetProfileService.mintFeedCredential",
  )(function* (input) {
    const response = yield* exchange({ ...input, purpose: "feed" });
    return yield* checkAnsweredAs(response, input.expectedEnvironmentId);
  });

  const verifyOwnerToken: FleetProfileServiceShape["verifyOwnerToken"] = Effect.fn(
    "FleetProfileService.verifyOwnerToken",
  )(function* (githubAccessToken) {
    yield* observeRevocations;
    const state = yield* SubscriptionRef.get(stateRef);
    if (state.ownerGithubId === null) {
      return {
        ok: false as const,
        status: 403 as const,
        code: "owner_not_configured" as const,
        message: "This mTalk environment has no GitHub owner signed in yet.",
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
          state.ownerGithubId === fence.ownerGithubId && authGeneration === fence.authGeneration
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
            state.ownerGithubId !== null && feedTokens.verify(token, nowMs, authGeneration),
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
      const state = yield* SubscriptionRef.get(stateRef);
      const tokens = yield* readStoredTokens();
      const signedIn =
        tokens !== null &&
        state.ownerGithubId !== null &&
        state.configRepo !== null &&
        !state.removedFromFleet;
      const fleetKnown = signedIn && state.lastSyncedAt !== null;
      return {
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
      Effect.flatMap((state) =>
        readStoredTokens().pipe(Effect.map((tokens) => usageHostReport(state, tokens !== null))),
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
    getFleetSettingsContext: Effect.fn("FleetProfileService.getFleetSettingsContext")(function* () {
      const generationBefore = authGeneration;
      const accessToken = yield* getValidAccessToken().pipe(Effect.orElseSucceed(() => null));
      // Re-read state AFTER token refresh and discard token if authGeneration changed mid-refresh.
      const state = yield* SubscriptionRef.get(stateRef);
      const validToken = authGeneration === generationBefore ? accessToken : null;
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
    }),
    getFleetSettingsState: Effect.fn("FleetProfileService.getFleetSettingsState")(function* () {
      const tokens = yield* readStoredTokens();
      const state = yield* SubscriptionRef.get(stateRef);
      const fleetConnected =
        state.ownerGithubId !== null && state.configRepo !== null && !state.removedFromFleet;
      return {
        localEnvironmentId,
        fleetConnected,
        writable: fleetConnected && tokens !== null,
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
