import * as Schema from "effect/Schema";
import { EnvironmentId, NonNegativeInt, ThreadId } from "../baseSchemas.ts";
import { ModelSelection } from "../modelSelection.ts";
import { ThreadGroup } from "../orchestrationV2.ts";
import { ProjectIconOverride } from "../project.ts";
import { ThreadPullRequestLink } from "../threadPullRequest.ts";

export const VELO_POD_WS_METHODS = {
  veloPodsStatus: "velo.pods.status",
  veloPodsDigest: "velo.pods.digest",
  veloPodsOrganize: "velo.pods.organize",
  veloPodsRecordOptOut: "velo.pods.recordOptOut",
} as const;

export const PodThreadRef = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type PodThreadRef = typeof PodThreadRef.Type;

export const PodThreadDigest = Schema.Struct({
  ...PodThreadRef.fields,
  title: Schema.String,
  messageCount: NonNegativeInt,
  latestMessageId: Schema.String,
  firstUser: Schema.String,
  lastUser: Schema.String,
  lastAssistant: Schema.optionalKey(Schema.String),
  lastAssistantAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  finished: Schema.Boolean,
  scheduled: Schema.Boolean,
});
export type PodThreadDigest = typeof PodThreadDigest.Type;

export const PodCandidateThread = Schema.Struct({
  ...PodThreadRef.fields,
  title: Schema.String,
  project: Schema.String,
  repository: Schema.String,
  defaultBranch: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  group: Schema.NullOr(ThreadGroup),
  excluded: Schema.Boolean,
  scheduled: Schema.Boolean,
  isOrchestrator: Schema.Boolean,
  settledAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  pullRequests: Schema.Array(ThreadPullRequestLink),
  messageCount: NonNegativeInt,
  finished: Schema.Boolean,
});
export type PodCandidateThread = typeof PodCandidateThread.Type;

export const PodRulePlacement = Schema.Struct({
  ...PodThreadRef.fields,
  group: ThreadGroup,
  /** When set, CAS-guards moving an existing 1-thread micro-Pod into a broader sibling Pod. */
  expectedGroup: Schema.optionalKey(Schema.NullOr(ThreadGroup)),
  source: Schema.Literals(["rule", "model"]),
  rule: Schema.optionalKey(Schema.Literals(["pr", "branch", "fold"])),
});
export type PodRulePlacement = typeof PodRulePlacement.Type;

export const PodArea = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  icon: Schema.optionalKey(ProjectIconOverride),
  groupIds: Schema.Array(Schema.String),
  threadKeys: Schema.Array(Schema.String),
});
export type PodArea = typeof PodArea.Type;

export const PodOrganizerModel = Schema.Struct({
  selection: ModelSelection,
  label: Schema.String,
  provider: Schema.String,
  economical: Schema.Boolean,
  reason: Schema.NullOr(Schema.Literals(["quota", "unavailable", "retry"])),
  unavailableUntil: Schema.NullOr(Schema.String),
  rates: Schema.optionalKey(Schema.Struct({ input: Schema.Number, output: Schema.Number })),
});
export type PodOrganizerModel = typeof PodOrganizerModel.Type;

export const PodOrganizerStatus = Schema.Struct({
  models: Schema.optionalKey(Schema.Array(PodOrganizerModel)),
  mode: Schema.optionalKey(Schema.Literals(["auto", "manual", "pinned"])),
  accounts: Schema.Array(Schema.String),
  state: Schema.Literals(["ready", "paused", "unconfigured"]),
  selection: Schema.NullOr(ModelSelection),
  model: Schema.NullOr(Schema.String),
  unavailableUntil: Schema.NullOr(Schema.String),
  lastRunAt: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  areas: Schema.optionalKey(Schema.Array(PodArea)),
});
export type PodOrganizerStatus = typeof PodOrganizerStatus.Type;

export const PodOrganizeInput = Schema.Struct({
  threads: Schema.Array(PodCandidateThread),
  accounts: Schema.Array(Schema.String),
  digests: Schema.Array(PodThreadDigest),
  /** True when the user clicks "Auto-group now" to bypass quiet debounce and backoff. */
  force: Schema.optionalKey(Schema.Boolean),
});
export type PodOrganizeInput = typeof PodOrganizeInput.Type;

export const PodOrganizeResult = Schema.Struct({
  placements: Schema.Array(PodRulePlacement),
  ran: Schema.Boolean,
  nextAt: Schema.optionalKey(Schema.Number),
  areas: Schema.optionalKey(Schema.Array(PodArea)),
});
export type PodOrganizeResult = typeof PodOrganizeResult.Type;

export const PodRecordOptOutInput = Schema.Struct({
  threads: Schema.Array(PodThreadRef).check(Schema.isMaxLength(300)),
  optedOut: Schema.Boolean,
});
export type PodRecordOptOutInput = typeof PodRecordOptOutInput.Type;

export class PodError extends Schema.TaggedError<PodError>()("PodError", {
  stage: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message() {
    return "Pods could not complete the operation.";
  }
}
