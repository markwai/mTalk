import * as Schema from "effect/Schema";
import { EnvironmentId, ThreadId, NonNegativeInt, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { PositiveInt, ProjectId } from "../baseSchemas.ts";
import { RuntimeMode } from "../providerPolicy.ts";
import { ChatAttachment, PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "../chatAttachment.ts";
import { OrchestrationMessageContext } from "../composerContext.ts";
import { ModelSelection } from "../modelSelection.ts";
import { ThreadPullRequestLink } from "../threadPullRequest.ts";

export const MTALK_WORKSTREAM_WS_METHODS = {
  mtalkWorkstreamsSnapshot: "mtalk.workstreams.snapshot",
  mtalkWorkstreamsSend: "mtalk.workstreams.send",
  mtalkWorkstreamsSends: "mtalk.workstreams.sends",
  mtalkWorkstreamsEvidence: "mtalk.workstreams.evidence",
  mtalkWorkstreamsDigest: "mtalk.workstreams.digest",
  mtalkWorkstreamsStatus: "mtalk.workstreams.status",
  mtalkWorkstreamsRename: "mtalk.workstreams.rename",
  mtalkWorkstreamsForget: "mtalk.workstreams.forget",
  mtalkWorkstreamsPlace: "mtalk.workstreams.place",
  mtalkWorkstreamsBriefRead: "mtalk.workstreams.brief.read",
  mtalkWorkstreamsBriefWrite: "mtalk.workstreams.brief.write",
  mtalkWorkstreamsGoals: "mtalk.workstreams.goals",
  mtalkWorkstreamsSuggestions: "mtalk.workstreams.suggestions",
  mtalkWorkstreamsBuild: "mtalk.workstreams.build",
} as const;
// Stored identities can predate the 60-character cap on newly assigned names.
export const ExistingWorkstreamName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(61),
  Schema.isPattern(/^[^\r\n]+$/),
);
export const WorkstreamName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(60),
  Schema.isPattern(/^[^\r\n]+$/),
);
export const WorkstreamRef = Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId });
export const WorkstreamEvidence = Schema.Struct({
  ...WorkstreamRef.fields,
  launchedBy: Schema.optionalKey(WorkstreamRef),
  scheduled: Schema.Boolean,
  defaultBranch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  stepHint: Schema.optionalKey(Schema.Literals(["dive", "architect", "full-send", "babysit"])),
});
export type WorkstreamEvidence = typeof WorkstreamEvidence.Type;
export const WorkstreamDigest = Schema.Struct({
  ...WorkstreamRef.fields,
  title: Schema.String,
  messageCount: NonNegativeInt,
  latestMessageId: Schema.String,
  firstUser: Schema.String,
  lastUser: Schema.String,
  ownerMessages: Schema.Array(Schema.String),
  lastAssistant: Schema.String,
  finished: Schema.Boolean,
  state: Schema.optionalKey(Schema.String),
});
export type WorkstreamDigest = typeof WorkstreamDigest.Type;
export const WorkstreamThread = Schema.Struct({
  ...WorkstreamRef.fields,
  title: Schema.String,
  project: Schema.String,
  repository: Schema.String,
  defaultBranch: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  tags: Schema.Array(Schema.String),
  automaticEligible: Schema.optionalKey(Schema.Boolean),
  personal: Schema.Boolean,
  excluded: Schema.Boolean,
  movedAway: Schema.optionalKey(Schema.Boolean),
  scheduled: Schema.Boolean,
  settledAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  snoozed: Schema.Boolean,
  waiting: Schema.Boolean,
  reply: Schema.Boolean,
  working: Schema.Boolean,
  failed: Schema.Boolean,
  interrupted: Schema.optionalKey(Schema.Boolean),
  pendingRequestId: Schema.optionalKey(Schema.String),
  plan: Schema.Boolean,
  pullRequests: Schema.Array(ThreadPullRequestLink),
  launchedBy: Schema.optionalKey(WorkstreamRef),
  stepHint: Schema.optionalKey(WorkstreamEvidence.fields.stepHint),
  messageCount: NonNegativeInt,
  latestMessageId: Schema.String,
  finished: Schema.Boolean,
});
export type WorkstreamThread = typeof WorkstreamThread.Type;
export const WORKSTREAM_GOAL_LABEL_LIMIT = 20;
export const WORKSTREAM_GOAL_READ_LIMIT = 300;
/** One line saying what the owner wants from a thread, rewritten when the owner says something new. */
export const WorkstreamGoalLine = Schema.Struct({
  ...WorkstreamRef.fields,
  goal: Schema.String,
  /** Fingerprint of the owner messages this line was written from. */
  covers: Schema.String,
});
export type WorkstreamGoalLine = typeof WorkstreamGoalLine.Type;
export const WorkstreamGoalsInput = Schema.Struct({
  label: Schema.Array(
    Schema.Struct({
      ...WorkstreamRef.fields,
      covers: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
      title: Schema.String,
      firstUser: Schema.String,
      ownerMessages: Schema.Array(Schema.String),
    }),
  ).check(Schema.isMaxLength(WORKSTREAM_GOAL_LABEL_LIMIT)),
  read: Schema.Array(WorkstreamRef).check(Schema.isMaxLength(WORKSTREAM_GOAL_READ_LIMIT)),
});
export type WorkstreamGoalsInput = typeof WorkstreamGoalsInput.Type;
export const WorkstreamGoalsResult = Schema.Struct({
  goals: Schema.Array(WorkstreamGoalLine),
  /** False when a thread that needed a new line did not get one. */
  labeled: Schema.Boolean,
});
export type WorkstreamGoalsResult = typeof WorkstreamGoalsResult.Type;
export const WORKSTREAM_SUGGESTION_THREAD_LIMIT = 300;
/** A grouping the organizer proposes for ungrouped threads; nothing moves until the owner accepts. */
export const WorkstreamSuggestion = Schema.Struct({
  id: Schema.String,
  /** A new name, or an existing workstream the threads would join. */
  name: ExistingWorkstreamName,
  goal: Schema.String,
  /** `project` gathers what the model left over: threads that only share a project. */
  source: Schema.Literals(["model", "project"]),
  threads: Schema.Array(WorkstreamRef),
});
export type WorkstreamSuggestion = typeof WorkstreamSuggestion.Type;
export const WorkstreamSuggestionsInput = Schema.Struct({
  /**
   * Suggestions the owner accepted or dismissed; their groupings are not proposed again. `name` is
   * the workstream the owner accepted it as, when that differs from the suggested one. `suggested`
   * and `threads` are what the owner was looking at, so an answer still counts after another
   * device's run rewrote the stored suggestion; clients that predate them send only the id.
   */
  resolve: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.optionalKey(ExistingWorkstreamName),
      suggested: Schema.optionalKey(ExistingWorkstreamName),
      threads: Schema.optionalKey(
        Schema.Array(WorkstreamRef).check(Schema.isMaxLength(WORKSTREAM_SUGGESTION_THREAD_LIMIT)),
      ),
    }),
  ).check(Schema.isMaxLength(50)),
  /** Fingerprint of `threads` and `existing`; empty reads the stored suggestions without a model. */
  covers: Schema.String.check(Schema.isMaxLength(64)),
  threads: Schema.Array(
    Schema.Struct({
      ...WorkstreamRef.fields,
      goal: Schema.String,
      project: Schema.String,
    }),
  ).check(Schema.isMaxLength(WORKSTREAM_SUGGESTION_THREAD_LIMIT)),
  existing: Schema.Array(
    Schema.Struct({ name: ExistingWorkstreamName, goal: Schema.String }),
  ).check(Schema.isMaxLength(200)),
});
export type WorkstreamSuggestionsInput = typeof WorkstreamSuggestionsInput.Type;
export const WorkstreamSuggestionsResult = Schema.Struct({
  suggestions: Schema.Array(WorkstreamSuggestion),
  /** What the stored suggestions were written from; differs from the request when none were written. */
  covers: Schema.String,
});
export type WorkstreamSuggestionsResult = typeof WorkstreamSuggestionsResult.Type;
export const WORKSTREAM_BUILD_START_LIMIT = 5;
/** What the owner asked the Goals page to build, with the open threads it may draw on. */
export const WorkstreamBuildInput = Schema.Struct({
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
  threads: Schema.Array(
    Schema.Struct({
      ...WorkstreamRef.fields,
      goal: Schema.String,
      project: Schema.String,
      /** The workstream the thread is in now, when it has one. */
      workstream: Schema.optionalKey(ExistingWorkstreamName),
    }),
  ).check(Schema.isMaxLength(WORKSTREAM_SUGGESTION_THREAD_LIMIT)),
  existing: Schema.Array(
    Schema.Struct({ name: ExistingWorkstreamName, goal: Schema.String }),
  ).check(Schema.isMaxLength(200)),
});
export type WorkstreamBuildInput = typeof WorkstreamBuildInput.Type;
/** A workstream to make in one step: threads to gather and new threads to start. Nothing is applied. */
export const WorkstreamBuildPlan = Schema.Struct({
  name: ExistingWorkstreamName,
  goal: Schema.String,
  threads: Schema.Array(WorkstreamRef),
  start: Schema.Array(Schema.Struct({ title: Schema.String, prompt: Schema.String })),
});
export type WorkstreamBuildPlan = typeof WorkstreamBuildPlan.Type;
export const WorkstreamBuildResult = Schema.Struct({
  /** Null when no cheap model is available or it gave no usable answer. */
  plan: Schema.NullOr(WorkstreamBuildPlan),
});
export type WorkstreamBuildResult = typeof WorkstreamBuildResult.Type;
export const WorkstreamPlacement = Schema.Struct({
  ...WorkstreamRef.fields,
  name: Schema.NullOr(ExistingWorkstreamName),
  model: Schema.String,
  recordedAt: Schema.optionalKey(Schema.Number),
  nameSet: Schema.optionalKey(Schema.String),
  reason: Schema.Literals(["rule", "model"]),
  rule: Schema.optionalKey(Schema.Literals(["launch", "pr", "branch"])),
  via: Schema.optionalKey(WorkstreamRef),
  messageCount: NonNegativeInt,
});
export type WorkstreamPlacement = typeof WorkstreamPlacement.Type;
export const WorkstreamPrPhase = Schema.Literals([
  "agents",
  "ready",
  "no-reviewers",
  "queued",
  "stacked",
  "waiting",
]);
export type WorkstreamPrPhase = typeof WorkstreamPrPhase.Type;
const WaitingOn = Schema.optionalKey(
  Schema.Literals(["checks", "reviewers", "checks-and-reviewers"]),
);
export const WorkstreamActivity = Schema.Struct({
  threads: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      messageCount: NonNegativeInt,
      latestMessageId: Schema.String,
      waiting: Schema.Boolean,
    }),
  ),
  prs: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      state: Schema.String,
      review: Schema.optionalKey(Schema.NullOr(Schema.String)),
      checks: Schema.optionalKey(Schema.NullOr(Schema.String)),
      draft: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
      /** Absent when the syncing server reads no reviewers, so older briefs still compare equal. */
      phase: Schema.optionalKey(WorkstreamPrPhase),
      waitingOn: WaitingOn,
    }),
  ),
});
export type WorkstreamActivity = typeof WorkstreamActivity.Type;
export const WorkstreamBrief = Schema.Struct({
  name: ExistingWorkstreamName,
  goal: Schema.String,
  where: Schema.String,
  nextStep: Schema.String,
  replies: Schema.Array(
    Schema.Struct({ ...WorkstreamRef.fields, suggestions: Schema.Array(Schema.String) }),
  ),
  model: Schema.String,
  writtenAt: Schema.Number,
  activity: WorkstreamActivity,
});
export type WorkstreamBrief = typeof WorkstreamBrief.Type;
export const WorkstreamBriefWriteResult = Schema.Struct({
  brief: Schema.NullOr(WorkstreamBrief),
  written: Schema.Boolean,
});
export type WorkstreamBriefWriteResult = typeof WorkstreamBriefWriteResult.Type;
const OrganizerModel = Schema.Struct({
  selection: ModelSelection,
  label: Schema.String,
  provider: Schema.String,
  economical: Schema.Boolean,
  reason: Schema.NullOr(Schema.Literals(["quota", "unavailable", "retry"])),
  unavailableUntil: Schema.NullOr(Schema.String),
  rates: Schema.optionalKey(Schema.Struct({ input: Schema.Number, output: Schema.Number })),
});
export const WorkstreamStatus = Schema.Struct({
  models: Schema.optionalKey(Schema.Array(OrganizerModel)),
  mode: Schema.optionalKey(Schema.Literals(["auto", "manual", "pinned"])),
  accounts: Schema.Array(Schema.String),
  state: Schema.Literals(["ready", "paused", "unconfigured"]),
  selection: Schema.NullOr(ModelSelection),
  model: Schema.NullOr(Schema.String),
  unavailableUntil: Schema.NullOr(Schema.String),
  placements: Schema.Array(WorkstreamPlacement),
});
export type WorkstreamStatus = typeof WorkstreamStatus.Type;
export const WorkstreamPlaceInput = Schema.Struct({
  threads: Schema.Array(WorkstreamThread),
  accounts: Schema.Array(Schema.String),
  digests: Schema.Array(WorkstreamDigest),
});
export type WorkstreamPlaceInput = typeof WorkstreamPlaceInput.Type;
export const WorkstreamBriefWriteInput = Schema.Struct({
  name: ExistingWorkstreamName,
  activity: WorkstreamActivity,
  digests: Schema.Array(WorkstreamDigest),
  prs: Schema.Array(ThreadPullRequestLink),
  refresh: Schema.Boolean,
  unavailable: Schema.optionalKey(
    Schema.Array(Schema.Struct({ ...WorkstreamRef.fields, title: Schema.String })),
  ),
});
export type WorkstreamBriefWriteInput = typeof WorkstreamBriefWriteInput.Type;
export class WorkstreamError extends Schema.TaggedError<WorkstreamError>()("WorkstreamError", {
  stage: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message() {
    return "Workstreams could not complete the operation.";
  }
}

export const WorkstreamPlaceResult = Schema.Struct({
  placements: Schema.Array(WorkstreamPlacement),
  ran: Schema.Boolean,
  nextAt: Schema.optionalKey(Schema.Number),
});
export type WorkstreamPlaceResult = typeof WorkstreamPlaceResult.Type;
export const WorkstreamBriefReadResult = Schema.Struct({
  brief: Schema.NullOr(WorkstreamBrief),
  goal: Schema.NullOr(Schema.String),
});
export type WorkstreamBriefReadResult = typeof WorkstreamBriefReadResult.Type;

export const WorkstreamSnapshot = Schema.Struct({
  name: ExistingWorkstreamName,
  leadThreadId: Schema.optionalKey(ThreadId),
  goal: Schema.String,
  members: Schema.Array(
    Schema.Struct({
      ...WorkstreamRef.fields,
      title: Schema.String,
      machine: Schema.String,
      projectId: Schema.NullOr(ProjectId),
      state: Schema.String,
      lastUser: Schema.String,
      lastAssistant: Schema.String,
      reachable: Schema.Boolean,
      updatedAt: Schema.optionalKey(Schema.String),
      reply: Schema.optionalKey(Schema.Boolean),
      branch: Schema.optionalKey(Schema.NullOr(Schema.String)),
      prs: Schema.optionalKey(Schema.Array(PositiveInt)),
    }),
  ),
  /** Absent from clients that predate review phases. */
  prs: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        number: PositiveInt,
        title: Schema.String.check(Schema.isMaxLength(120)),
        status: Schema.Literals([
          ...WorkstreamPrPhase.literals,
          "you",
          "blocked",
          "moving",
          "review",
          "idle",
          "done",
        ]),
        waitingOn: WaitingOn,
      }),
    ).check(Schema.isMaxLength(40)),
  ),
});
export type WorkstreamSnapshot = typeof WorkstreamSnapshot.Type;
export const WorkstreamSnapshotInput = Schema.Struct({
  ...WorkstreamSnapshot.fields,
  /**
   * Set when the owner made this workstream from a plan: the machine keeps `goal` as the
   * workstream's goal unless it already has one. Sent to the organizer only, which owns goals.
   */
  adoptGoal: Schema.optionalKey(Schema.Boolean),
});
export type WorkstreamSnapshotInput = typeof WorkstreamSnapshotInput.Type;
export const WorkstreamSendTarget = Schema.Union([
  Schema.Struct({ type: Schema.Literal("auto") }),
  Schema.Struct({ type: Schema.Literal("lead") }),
  Schema.Struct({
    type: Schema.Literal("thread"),
    threadId: ThreadId,
    environmentId: Schema.optionalKey(EnvironmentId),
    expectedRuntimeMode: Schema.optionalKey(RuntimeMode),
  }),
  Schema.Struct({ type: Schema.Literal("new") }),
]);
export type WorkstreamSendTarget = typeof WorkstreamSendTarget.Type;
export const WorkstreamSend = Schema.Struct({
  name: ExistingWorkstreamName,
  sendId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  target: WorkstreamSendTarget,
  message: Schema.Struct({
    text: Schema.String.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
    attachments: Schema.Array(ChatAttachment),
    context: Schema.optionalKey(OrchestrationMessageContext),
  }),
  modelSelection: Schema.optionalKey(ModelSelection),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  followUpBehavior: Schema.optionalKey(Schema.Literals(["steer", "queue"])),
  projectId: Schema.optionalKey(ProjectId),
  scratchProjectId: Schema.optionalKey(ProjectId),
});
export type WorkstreamSend = typeof WorkstreamSend.Type;
export const WorkstreamSendReceipt = Schema.Struct({
  sendId: Schema.String,
  messageId: Schema.optionalKey(Schema.String),
  name: ExistingWorkstreamName,
  text: Schema.String,
  attachmentCount: NonNegativeInt,
  status: Schema.Literals(["delivered", "queued", "started", "answered", "refused"]),
  environmentId: Schema.optionalKey(EnvironmentId),
  threadId: Schema.optionalKey(ThreadId),
  title: Schema.optionalKey(Schema.String),
  why: Schema.String,
  auto: Schema.Boolean,
  createdAt: Schema.String,
});
export type WorkstreamSendReceipt = typeof WorkstreamSendReceipt.Type;
