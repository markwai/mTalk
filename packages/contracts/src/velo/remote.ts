import * as Schema from "effect/Schema";

import { AuthMcpClientAccess } from "../auth.ts";
import { EnvironmentId, NonNegativeInt, TrimmedNonEmptyString } from "../baseSchemas.ts";

/** Fork-only HTTP route for GitHub-verified direct fleet pairing exchange. */
export const VELO_FLEET_AUTH_EXCHANGE_ROUTE = "/api/velo/fleet-auth/exchange" as const;

export const VELO_REMOTE_WS_METHODS = {
  veloTunnelStatus: "velo.tunnel.status",
  veloTunnelConfigure: "velo.tunnel.configure",
  veloTunnelDisconnect: "velo.tunnel.disconnect",
  veloUsageHostSet: "velo.usage.host.set",
  veloUsageHostClear: "velo.usage.host.clear",
  veloSearchHostSet: "velo.search.host.set",
  veloSearchHostClear: "velo.search.host.clear",
  veloProfileStatus: "velo.profile.status",
  veloProfileStartDeviceAuth: "velo.profile.startDeviceAuth",
  veloProfilePollDeviceAuth: "velo.profile.pollDeviceAuth",
  veloProfileConfigure: "velo.profile.configure",
  veloProfileSyncNow: "velo.profile.syncNow",
  veloProfileSignOut: "velo.profile.signOut",
  veloProfileRemoveEnvironment: "velo.profile.removeEnvironment",
  veloProfileRejoinFleet: "velo.profile.rejoinFleet",
  veloProfileMintRemotePairing: "velo.profile.mintRemotePairing",
  veloUpdateCheck: "velo.update.check",
  veloUpdateApply: "velo.update.apply",
  veloUpdateLog: "velo.update.log",
} as const;

export const VeloTunnelRuntimePhase = Schema.Literals(["disabled", "starting", "running", "error"]);
export type VeloTunnelRuntimePhase = typeof VeloTunnelRuntimePhase.Type;

export const VeloTunnelStatus = Schema.Struct({
  configured: Schema.Boolean,
  enabled: Schema.Boolean,
  phase: VeloTunnelRuntimePhase,
  hostname: Schema.NullOr(Schema.String),
  publicUrl: Schema.NullOr(Schema.String),
  tunnelId: Schema.NullOr(Schema.String),
  tunnelName: Schema.NullOr(Schema.String),
  cloudflaredAvailable: Schema.Boolean,
  cloudflaredVersion: Schema.NullOr(Schema.String),
  readyConnections: Schema.NullOr(NonNegativeInt),
  suggestedSlug: Schema.optionalKey(Schema.String),
  cloudflaredCertPresent: Schema.optionalKey(Schema.Boolean),
  detectedDomain: Schema.optionalKey(Schema.NullOr(Schema.String)),
  lastError: Schema.NullOr(Schema.String),
});
export type VeloTunnelStatus = typeof VeloTunnelStatus.Type;

export const VeloTunnelConfigureAutoInput = Schema.Struct({
  mode: Schema.Literal("cloudflared_auto"),
  slug: Schema.optionalKey(TrimmedNonEmptyString),
  domain: Schema.optionalKey(TrimmedNonEmptyString),
});
export type VeloTunnelConfigureAutoInput = typeof VeloTunnelConfigureAutoInput.Type;

export const VeloTunnelConfigureApiInput = Schema.Struct({
  mode: Schema.Literal("cloudflare_api"),
  apiToken: TrimmedNonEmptyString,
  domain: TrimmedNonEmptyString,
  slug: TrimmedNonEmptyString,
});
export type VeloTunnelConfigureApiInput = typeof VeloTunnelConfigureApiInput.Type;

export const VeloTunnelConfigureManualInput = Schema.Struct({
  mode: Schema.Literal("manual_token"),
  hostname: TrimmedNonEmptyString,
  tunnelToken: TrimmedNonEmptyString,
  tunnelId: Schema.optionalKey(TrimmedNonEmptyString),
  tunnelName: Schema.optionalKey(TrimmedNonEmptyString),
});
export type VeloTunnelConfigureManualInput = typeof VeloTunnelConfigureManualInput.Type;

export const VeloTunnelConfigureInput = Schema.Union([
  VeloTunnelConfigureAutoInput,
  VeloTunnelConfigureApiInput,
  VeloTunnelConfigureManualInput,
]);
export type VeloTunnelConfigureInput = typeof VeloTunnelConfigureInput.Type;

export const VeloEndpointKind = Schema.Literals(["cloudflare", "tailscale", "lan"]);
export type VeloEndpointKind = typeof VeloEndpointKind.Type;

export const VeloPublishedEndpoint = Schema.Struct({
  kind: VeloEndpointKind,
  url: TrimmedNonEmptyString,
});
export type VeloPublishedEndpoint = typeof VeloPublishedEndpoint.Type;

export const VeloPublishedEnvironment = Schema.Struct({
  version: Schema.Literal(1),
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  platform: Schema.String,
  endpoints: Schema.Array(VeloPublishedEndpoint),
  updatedAt: TrimmedNonEmptyString,
  /** True on builds with fleet auto-link, removal markers, and automatic search host support. */
  autoLink: Schema.optionalKey(Schema.Boolean),
});
export type VeloPublishedEnvironment = typeof VeloPublishedEnvironment.Type;

export const VeloRemovedEnvironment = Schema.Struct({
  version: Schema.Literal(1),
  environmentId: EnvironmentId,
  label: Schema.optionalKey(Schema.NullOr(Schema.String)),
  removedAt: TrimmedNonEmptyString,
  removedBy: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type VeloRemovedEnvironment = typeof VeloRemovedEnvironment.Type;

export const VeloFleetAutoLinkStatus = Schema.Struct({
  environmentId: EnvironmentId,
  state: Schema.Literals(["linked", "skipped", "error"]),
  reason: Schema.NullOr(Schema.String),
});
export type VeloFleetAutoLinkStatus = typeof VeloFleetAutoLinkStatus.Type;

export const VeloUserProfileDoc = Schema.Struct({
  version: Schema.Literal(1),
  ownerGithubId: NonNegativeInt,
  ownerLogin: TrimmedNonEmptyString,
  baseDomain: Schema.optionalKey(TrimmedNonEmptyString),
  updatedAt: TrimmedNonEmptyString,
});
export type VeloUserProfileDoc = typeof VeloUserProfileDoc.Type;

export const VeloConfigRepoRef = Schema.Struct({
  repositoryId: Schema.optionalKey(NonNegativeInt),
  owner: TrimmedNonEmptyString,
  repo: TrimmedNonEmptyString,
  fullName: TrimmedNonEmptyString,
  htmlUrl: TrimmedNonEmptyString,
  isPrivate: Schema.Boolean,
});
export type VeloConfigRepoRef = typeof VeloConfigRepoRef.Type;

export const VeloProfileStatus = Schema.Struct({
  signedIn: Schema.Boolean,
  githubClientId: Schema.NullOr(Schema.String),
  githubAppSlug: Schema.NullOr(Schema.String),
  ownerGithubId: Schema.NullOr(NonNegativeInt),
  ownerLogin: Schema.NullOr(Schema.String),
  configRepo: Schema.NullOr(VeloConfigRepoRef),
  availableRepos: Schema.Array(VeloConfigRepoRef),
  requireDeviceApproval: Schema.Boolean,
  lastSyncedAt: Schema.NullOr(Schema.String),
  lastSyncError: Schema.NullOr(Schema.String),
  localEnvironmentId: EnvironmentId,
  environments: Schema.Array(VeloPublishedEnvironment),
  /** True when this Mac has a removal marker in the config repo and must not publish or link. */
  removedFromFleet: Schema.optionalKey(Schema.Boolean),
  /** Last per-peer auto-link reconciliation state from this Mac. */
  autoLinkStatuses: Schema.optionalKey(Schema.Array(VeloFleetAutoLinkStatus)),
});
export type VeloProfileStatus = typeof VeloProfileStatus.Type;

export const VeloProfileRemoveEnvironmentInput = Schema.Struct({
  environmentId: EnvironmentId,
});
export type VeloProfileRemoveEnvironmentInput = typeof VeloProfileRemoveEnvironmentInput.Type;

export const VeloProfileStartDeviceAuthInput = Schema.Struct({
  githubClientId: Schema.optionalKey(TrimmedNonEmptyString),
  githubAppSlug: Schema.optionalKey(TrimmedNonEmptyString),
});
export type VeloProfileStartDeviceAuthInput = typeof VeloProfileStartDeviceAuthInput.Type;

export const VeloProfileStartDeviceAuthResult = Schema.Struct({
  deviceCode: TrimmedNonEmptyString,
  userCode: TrimmedNonEmptyString,
  verificationUri: TrimmedNonEmptyString,
  expiresIn: NonNegativeInt,
  interval: NonNegativeInt,
});
export type VeloProfileStartDeviceAuthResult = typeof VeloProfileStartDeviceAuthResult.Type;

export const VeloProfilePollDeviceAuthInput = Schema.Struct({
  deviceCode: TrimmedNonEmptyString,
  githubClientId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type VeloProfilePollDeviceAuthInput = typeof VeloProfilePollDeviceAuthInput.Type;

export const VeloProfilePollDeviceAuthResult = Schema.Struct({
  status: Schema.Literals(["pending", "slow_down", "expired", "denied", "authorized"]),
  interval: Schema.optionalKey(NonNegativeInt),
  profile: Schema.optionalKey(VeloProfileStatus),
});
export type VeloProfilePollDeviceAuthResult = typeof VeloProfilePollDeviceAuthResult.Type;

export const VeloProfileConfigureInput = Schema.Struct({
  githubClientId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  githubAppSlug: Schema.optionalKey(Schema.NullOr(Schema.String)),
  configRepoFullName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  requireDeviceApproval: Schema.optionalKey(Schema.Boolean),
});
export type VeloProfileConfigureInput = typeof VeloProfileConfigureInput.Type;

/** `feed` returns a read-only token that only the read-only `/api/velo/fleet/*` routes accept. */
export const VeloFleetExchangePurpose = Schema.Literals(["client", "peer-link", "feed"]);
export type VeloFleetExchangePurpose = typeof VeloFleetExchangePurpose.Type;

export const VeloProfileMintRemotePairingInput = Schema.Struct({
  targetBaseUrl: TrimmedNonEmptyString,
  expectedEnvironmentId: Schema.optionalKey(EnvironmentId),
  clientLabel: Schema.optionalKey(TrimmedNonEmptyString),
  purpose: Schema.optionalKey(VeloFleetExchangePurpose),
  access: Schema.optionalKey(AuthMcpClientAccess),
});
export type VeloProfileMintRemotePairingInput = typeof VeloProfileMintRemotePairingInput.Type;

export const VeloFleetAuthExchangeRequest = Schema.Struct({
  githubAccessToken: TrimmedNonEmptyString,
  clientLabel: Schema.optionalKey(TrimmedNonEmptyString),
  purpose: Schema.optionalKey(VeloFleetExchangePurpose),
  access: Schema.optionalKey(AuthMcpClientAccess),
});
export type VeloFleetAuthExchangeRequest = typeof VeloFleetAuthExchangeRequest.Type;

export const VeloFleetAuthExchangeResponse = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  /** A one-time pairing code, or for purpose `feed` the feed bearer token itself. */
  pairingCode: TrimmedNonEmptyString,
  expiresAt: TrimmedNonEmptyString,
});
export type VeloFleetAuthExchangeResponse = typeof VeloFleetAuthExchangeResponse.Type;

export const VeloUpdateTier = Schema.Literals(["none", "app-code", "full-shell"]);
export type VeloUpdateTier = typeof VeloUpdateTier.Type;

export const VeloOverlayArtifact = Schema.Struct({
  assetName: TrimmedNonEmptyString,
  sha256: TrimmedNonEmptyString,
  sizeBytes: Schema.Number,
  buildId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type VeloOverlayArtifact = typeof VeloOverlayArtifact.Type;

export const VeloOverlayManifest = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  releaseTag: TrimmedNonEmptyString,
  commit: TrimmedNonEmptyString,
  builtAt: TrimmedNonEmptyString,
  arch: TrimmedNonEmptyString,
  platform: Schema.Literal("darwin"),
  shellCompatHash: TrimmedNonEmptyString,
  nativeRuntimeHash: TrimmedNonEmptyString,
  appCode: VeloOverlayArtifact,
  fullApp: VeloOverlayArtifact,
});
export type VeloOverlayManifest = typeof VeloOverlayManifest.Type;

export const VeloComponentVersion = Schema.Struct({
  releaseTag: Schema.NullOr(Schema.String),
  commit: Schema.NullOr(Schema.String),
  builtAt: Schema.NullOr(Schema.String),
  buildId: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type VeloComponentVersion = typeof VeloComponentVersion.Type;

export const VeloBuildInfo = Schema.Struct({
  releaseTag: Schema.NullOr(Schema.String),
  commit: Schema.NullOr(Schema.String),
  builtAt: Schema.NullOr(Schema.String),
  releaseRepo: Schema.String,
  arch: Schema.String,
  platform: Schema.String,
  canSelfUpdate: Schema.Boolean,
  shellCompatHash: Schema.optionalKey(Schema.NullOr(Schema.String)),
  nativeRuntimeHash: Schema.optionalKey(Schema.NullOr(Schema.String)),
  shellBuildId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  appCodeBuildId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  overlayActive: Schema.optionalKey(Schema.Boolean),
  overlaySupported: Schema.optionalKey(Schema.Boolean),
  components: Schema.optionalKey(
    Schema.Struct({
      shell: VeloComponentVersion,
      appCode: VeloComponentVersion,
    }),
  ),
});
export type VeloBuildInfo = typeof VeloBuildInfo.Type;

export const VeloUpdateCheckResult = Schema.Struct({
  current: VeloBuildInfo,
  latestTag: Schema.NullOr(Schema.String),
  latestTitle: Schema.NullOr(Schema.String),
  latestPublishedAt: Schema.NullOr(Schema.String),
  latestNotes: Schema.NullOr(Schema.String),
  releaseUrl: Schema.NullOr(Schema.String),
  assetUrl: Schema.NullOr(Schema.String),
  checksumsUrl: Schema.NullOr(Schema.String),
  updateAvailable: Schema.Boolean,
  checkedAt: Schema.String,
  plannedTier: Schema.optionalKey(VeloUpdateTier),
  activeTurnCount: Schema.optionalKey(Schema.Number),
  overlaySupported: Schema.optionalKey(Schema.Boolean),
});
export type VeloUpdateCheckResult = typeof VeloUpdateCheckResult.Type;

export const VeloUpdateApplyInput = Schema.Struct({
  tag: Schema.optionalKey(TrimmedNonEmptyString),
  force: Schema.optionalKey(Schema.Boolean),
});
export type VeloUpdateApplyInput = typeof VeloUpdateApplyInput.Type;

export const VeloUpdateApplyResult = Schema.Struct({
  started: Schema.Boolean,
  targetTag: TrimmedNonEmptyString,
  message: Schema.String,
  tier: Schema.optionalKey(Schema.Literals(["app-code", "full-shell"])),
  blockedByActiveWork: Schema.optionalKey(Schema.Boolean),
  activeTurnCount: Schema.optionalKey(Schema.Number),
  requestId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type VeloUpdateApplyResult = typeof VeloUpdateApplyResult.Type;

export const VeloUpdateLogResult = Schema.Struct({
  current: VeloBuildInfo,
  logPath: Schema.String,
  exists: Schema.Boolean,
  truncated: Schema.Boolean,
  content: Schema.String,
  updatedAt: Schema.NullOr(Schema.String),
});
export type VeloUpdateLogResult = typeof VeloUpdateLogResult.Type;

export class VeloRemoteError extends Schema.TaggedError<VeloRemoteError>()("VeloRemoteError", {
  message: Schema.String,
}) {}
