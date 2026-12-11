import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { UsageHostChoice } from "./usage/host.ts";

/** Fork-only read-only peer feed route for side-effect-free fleet index mirroring. */
export const MTALK_FLEET_FEED_ROUTE = "/api/mtalk/fleet/feed" as const;
/** Fork-only read-only search of a Mac's fleet index; the search host answers for the fleet. */
export const MTALK_FLEET_SEARCH_ROUTE = "/api/mtalk/fleet/search" as const;
/** Fork-only read-only Fleet Repo Catalog listing, read from the search host by other Macs. */
export const MTALK_FLEET_REPOS_ROUTE = "/api/mtalk/fleet/repos" as const;

export const MTALK_FLEET_WS_METHODS = {
  mtalkFleetSearch: "mtalk.fleet.search",
  mtalkFleetStatus: "mtalk.fleet.status",
  mtalkFleetUpdateConfig: "mtalk.fleet.updateConfig",
  mtalkFleetSyncNow: "mtalk.fleet.syncNow",
  mtalkFleetListRepos: "mtalk.fleet.listRepos",
  mtalkFleetUpsertRepo: "mtalk.fleet.upsertRepo",
  mtalkFleetImportReposJson: "mtalk.fleet.importReposJson",
  mtalkFleetEnsureRepo: "mtalk.fleet.ensureRepo",
  mtalkFleetPreviewClone: "mtalk.fleet.previewClone",
} as const;

/**
 * The fleet's search host, saved as `search-host.json` in `mtalk-config`. Only that Mac mirrors
 * the other Macs' feeds; every Mac still indexes and serves its own threads.
 */
export const FleetSearchHostChoice = UsageHostChoice;
export type FleetSearchHostChoice = typeof FleetSearchHostChoice.Type;
export const FleetSearchHostSetInput = Schema.Struct({ environmentId: EnvironmentId });

export const FleetRepoOverride = Schema.Struct({
  repository: TrimmedNonEmptyString,
  dir: Schema.optionalKey(TrimmedNonEmptyString),
  path: Schema.optionalKey(TrimmedNonEmptyString),
  skip: Schema.optionalKey(Schema.Boolean),
});
export type FleetRepoOverride = typeof FleetRepoOverride.Type;

export const FleetConfig = Schema.Struct({
  /** Maximum mirrored row bytes, excluding local rows and SQLite WAL/free space. */
  maxMirrorBytes: NonNegativeInt,
  /** Parent folder override when configured; otherwise clones use the Add project base directory. */
  defaultCloneRoot: TrimmedNonEmptyString,
  /** Background peer pull cadence in seconds on the search host. */
  syncIntervalSeconds: NonNegativeInt,
  repoOverrides: Schema.Array(FleetRepoOverride),
});
export type FleetConfig = typeof FleetConfig.Type;

export const FleetConfigPatch = Schema.Struct({
  maxMirrorBytes: Schema.optionalKey(NonNegativeInt),
  defaultCloneRoot: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  syncIntervalSeconds: Schema.optionalKey(NonNegativeInt),
  repoOverrides: Schema.optionalKey(Schema.Array(FleetRepoOverride)),
});
export type FleetConfigPatch = typeof FleetConfigPatch.Type;

export const FleetPeerStatus = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  reachable: Schema.Boolean,
  isLocal: Schema.Boolean,
  lastSyncedAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
  threadCount: NonNegativeInt,
  itemCount: NonNegativeInt,
  oldestItemAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type FleetPeerStatus = typeof FleetPeerStatus.Type;

export const FleetStatusResult = Schema.Struct({
  localEnvironmentId: EnvironmentId,
  localLabel: Schema.String,
  config: FleetConfig,
  dbBytes: NonNegativeInt,
  mirroredBytes: Schema.optionalKey(NonNegativeInt),
  totalThreads: NonNegativeInt,
  totalItems: NonNegativeInt,
  totalRepos: NonNegativeInt,
  peers: Schema.Array(FleetPeerStatus),
  /** The fleet's search host as this Mac last read it; null when none is chosen. */
  searchHost: Schema.optionalKey(Schema.NullOr(FleetSearchHostChoice)),
  /** Whether this Mac is the search host and so mirrors the other Macs. */
  isSearchHost: Schema.optionalKey(Schema.Boolean),
});
export type FleetStatusResult = typeof FleetStatusResult.Type;

export const FleetSearchSource = Schema.Literals(["title", "user", "assistant", "tool"]);
export type FleetSearchSource = typeof FleetSearchSource.Type;

export const FleetSearchInput = Schema.Struct({
  query: Schema.String,
  limit: Schema.optionalKey(NonNegativeInt),
  environmentId: Schema.optionalKey(EnvironmentId),
  includeArchived: Schema.optionalKey(Schema.Boolean),
  includeLocal: Schema.optionalKey(Schema.Boolean),
});
export type FleetSearchInput = typeof FleetSearchInput.Type;

export const FleetSearchMatch = Schema.Struct({
  workstreamLead: Schema.optionalKey(Schema.Boolean),
  environmentId: EnvironmentId,
  machineLabel: Schema.String,
  threadId: ThreadId,
  projectId: ProjectId,
  projectTitle: Schema.String,
  repository: Schema.NullOr(Schema.String),
  title: Schema.String,
  branch: Schema.NullOr(Schema.String),
  source: FleetSearchSource,
  snippet: Schema.String,
  archived: Schema.Boolean,
  settled: Schema.Boolean,
  reachable: Schema.Boolean,
  lastSyncedAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  messageCreatedAt: Schema.NullOr(Schema.String),
});
export type FleetSearchMatch = typeof FleetSearchMatch.Type;

/**
 * Whether a Mac that is not the search host could ask the search host. Absent when this Mac is
 * the search host or none is chosen; `reachable: false` means only this Mac's rows answered.
 */
export const FleetSearchHostReach = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  reachable: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});
export type FleetSearchHostReach = typeof FleetSearchHostReach.Type;

export const FleetSearchResult = Schema.Struct({
  matches: Schema.Array(FleetSearchMatch),
  indexUpdatedAt: Schema.String,
  searchHost: Schema.optionalKey(FleetSearchHostReach),
  /** How far back the search host still mirrors other Macs; null when it mirrors none. */
  mirrorReachAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type FleetSearchResult = typeof FleetSearchResult.Type;

export const FleetRepoPresence = Schema.Struct({
  environmentId: EnvironmentId,
  machineLabel: Schema.String,
  projectId: ProjectId,
  workspaceRoot: Schema.String,
  reachable: Schema.Boolean,
});
export type FleetRepoPresence = typeof FleetRepoPresence.Type;

export const FleetRepoEntry = Schema.Struct({
  /** Catalog key: `owner/repo` for GitHub, `host/owner/repo` for other forges. */
  repository: TrimmedNonEmptyString,
  remoteUrl: Schema.NullOr(Schema.String),
  title: Schema.String,
  defaultBranch: Schema.NullOr(Schema.String),
  dir: Schema.NullOr(Schema.String),
  path: Schema.NullOr(Schema.String),
  skip: Schema.Boolean,
  presentOn: Schema.Array(FleetRepoPresence),
});
export type FleetRepoEntry = typeof FleetRepoEntry.Type;

export const FleetListReposResult = Schema.Struct({
  defaultCloneRoot: Schema.String,
  repos: Schema.Array(FleetRepoEntry),
  machines: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        environmentId: EnvironmentId,
        label: Schema.String,
        reachable: Schema.Boolean,
        lastSyncedAt: Schema.NullOr(Schema.String),
      }),
    ),
  ),
  searchHost: Schema.optionalKey(FleetSearchHostReach),
});
export type FleetListReposResult = typeof FleetListReposResult.Type;

export const FleetUpsertRepoInput = Schema.Struct({
  repository: TrimmedNonEmptyString,
  remoteUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  title: Schema.optionalKey(TrimmedNonEmptyString),
  defaultBranch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  dir: Schema.optionalKey(Schema.NullOr(Schema.String)),
  path: Schema.optionalKey(Schema.NullOr(Schema.String)),
  skip: Schema.optionalKey(Schema.Boolean),
});
export type FleetUpsertRepoInput = typeof FleetUpsertRepoInput.Type;

export const FleetImportReposJsonInput = Schema.Struct({
  jsonText: Schema.String,
  /** Optional machine key inside `roots` to adopt as this machine's `defaultCloneRoot`. */
  machineKey: Schema.optionalKey(TrimmedNonEmptyString),
});
export type FleetImportReposJsonInput = typeof FleetImportReposJsonInput.Type;

export const FleetImportReposJsonResult = Schema.Struct({
  importedCount: NonNegativeInt,
  defaultCloneRoot: Schema.String,
});
export type FleetImportReposJsonResult = typeof FleetImportReposJsonResult.Type;

export const FleetEnsureRepoInput = Schema.Struct({
  wait: Schema.optionalKey(Schema.Boolean),
  /** When true, inspect an in-flight clone without restarting failed or cancelled attempts. */
  poll: Schema.optionalKey(Schema.Boolean),
  /** Catalog key (`owner/repo` for GitHub, otherwise `host/owner/repo`) or git URL. */
  repository: TrimmedNonEmptyString,
  remoteUrl: Schema.optionalKey(TrimmedNonEmptyString),
  destinationPath: Schema.optionalKey(TrimmedNonEmptyString),
  title: Schema.optionalKey(TrimmedNonEmptyString),
});
export type FleetEnsureRepoInput = typeof FleetEnsureRepoInput.Type;

export const FleetEnsureRepoResult = Schema.Struct({
  status: Schema.Literals(["already_present", "cloned", "cloning"]),
  repository: Schema.String,
  projectId: ProjectId,
  workspaceRoot: Schema.String,
  title: Schema.String,
  restoredArchived: Schema.optionalKey(Schema.Literal(true)),
});
export type FleetEnsureRepoResult = typeof FleetEnsureRepoResult.Type;

export const FleetPreviewCloneInput = Schema.Struct({
  repository: TrimmedNonEmptyString,
  remoteUrl: Schema.optionalKey(TrimmedNonEmptyString),
});
export type FleetPreviewCloneInput = typeof FleetPreviewCloneInput.Type;

export const FleetPreviewCloneResult = Schema.Struct({
  destinationPath: TrimmedNonEmptyString,
  displayPath: TrimmedNonEmptyString,
  archivedProjectId: Schema.optionalKey(ProjectId),
  archivedHasUsableCheckout: Schema.optionalKey(Schema.Boolean),
});
export type FleetPreviewCloneResult = typeof FleetPreviewCloneResult.Type;

export const FleetSyncNowResult = Schema.Struct({
  indexedLocalThreads: NonNegativeInt,
  indexedLocalItems: NonNegativeInt,
  syncedPeers: NonNegativeInt,
  failedPeers: NonNegativeInt,
});
export type FleetSyncNowResult = typeof FleetSyncNowResult.Type;

/** Wire schemas for `GET /api/mtalk/fleet/feed`. */
export const FleetFeedThread = Schema.Struct({
  workstreamLead: Schema.optionalKey(Schema.Boolean),
  threadId: ThreadId,
  projectId: ProjectId,
  projectTitle: Schema.String,
  repository: Schema.NullOr(Schema.String),
  title: Schema.String,
  branch: Schema.NullOr(Schema.String),
  archived: Schema.Boolean,
  settled: Schema.Boolean,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type FleetFeedThread = typeof FleetFeedThread.Type;

export const FleetFeedItem = Schema.Struct({
  itemId: Schema.String,
  threadId: ThreadId,
  source: FleetSearchSource,
  text: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type FleetFeedItem = typeof FleetFeedItem.Type;

export const FleetFeedRepo = Schema.Struct({
  repository: TrimmedNonEmptyString,
  remoteUrl: Schema.NullOr(Schema.String),
  title: Schema.String,
  defaultBranch: Schema.NullOr(Schema.String),
  dir: Schema.NullOr(Schema.String),
  path: Schema.NullOr(Schema.String),
  skip: Schema.Boolean,
  projectId: Schema.NullOr(ProjectId),
  workspaceRoot: Schema.NullOr(Schema.String),
});
export type FleetFeedRepo = typeof FleetFeedRepo.Type;

export const FleetFeedCursor = Schema.Struct({
  updatedAt: Schema.String,
  id: Schema.String,
});
export type FleetFeedCursor = typeof FleetFeedCursor.Type;

export const FleetFeedQuery = Schema.Struct({
  since: Schema.NullOr(Schema.String),
  limit: Schema.optionalKey(NonNegativeInt),
  threadCursor: Schema.optionalKey(Schema.NullOr(FleetFeedCursor)),
  itemCursor: Schema.optionalKey(Schema.NullOr(FleetFeedCursor)),
});
export type FleetFeedQuery = typeof FleetFeedQuery.Type;

export const FleetFeedPayload = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  generatedAt: Schema.String,
  nextCursor: Schema.NullOr(Schema.String),
  threadCursor: Schema.optionalKey(Schema.NullOr(FleetFeedCursor)),
  itemCursor: Schema.optionalKey(Schema.NullOr(FleetFeedCursor)),
  threadsHasMore: Schema.optionalKey(Schema.Boolean),
  itemsHasMore: Schema.optionalKey(Schema.Boolean),
  threads: Schema.Array(FleetFeedThread),
  items: Schema.Array(FleetFeedItem),
  repos: Schema.Array(FleetFeedRepo),
});
export type FleetFeedPayload = typeof FleetFeedPayload.Type;

export class FleetError extends Schema.TaggedError<FleetError>()("FleetError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}
