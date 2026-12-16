import { withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import {
  backgroundWorkHoldsCompletion,
  turnItemUpdateCanEndBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  type AttachmentCreateUploadUrlInput,
  type AuthMcpClientAccess,
  type ChatAttachment,
  ChatFileAttachment,
  ChatImageAttachment,
  CommandId,
  type EnvironmentId,
  isMovedThreadId,
  isOrchestrationV2WorkActive,
  linkOriginIsFenced,
  MessageId,
  MTALK_APP_PROJECT_ID,
  type OrchestrationV2DomainEvent,
  type OrchestratorMcpFailure,
  ThreadHandoffError,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadHandoff,
  type OrchestrationV2ThreadHandoffAutoClone,
  type OrchestrationV2ThreadHandoffMessage,
  type OrchestratorMcpImportedMessage,
  type OrchestratorMcpThreadImportMessage,
  type ProjectId,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
  repositoryGroupingKeyOf,
  type RuntimeMode,
  type ThreadGroup,
  type ThreadHandoffAutoCloneOption,
  type ThreadHandoffOption,
  type ThreadHandoffProjectChoice,
  type ThreadHandoffSourceRepo,
  type ThreadHandoffTransferKind,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { runtimeModeRank } from "../../mcp/delegatedTaskModes.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { AttachmentToolkit } from "../../mcp/toolkits/attachment/tools.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import { FleetToolkit, isSafeHandoffCloneUrl } from "../../mtalk/fleet/FleetMcpToolkit.ts";
import { fleetRepositoryIdentity } from "../../mtalk/fleet/FleetRepository.ts";
import * as AttachmentClaims from "../../orchestration-v2/AttachmentClaims.ts";
import { withoutGuestAttribution } from "../../orchestration-v2/GuestShareDecider.ts";
import { isProviderSignOutPrompt } from "../../orchestration-v2/CommandPolicy.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../../orchestration-v2/UserFacingErrors.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../../serverActivation.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import { projectFolders } from "../../workspace/WorkspaceFolders.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import * as HandoffGit from "./HandoffGit.ts";
import {
  formatScratchSkipNotice,
  inspectScratchFolder,
  packScratchFolder,
} from "./HandoffScratch.ts";

/** What the thread there starts with, unless the move names its own. */
const DEFAULT_CONTINUATION =
  "This thread was just moved here from another machine, with its conversation and its uncommitted work. Continue where it left off.";

const LFS_DOWNLOAD_GUIDANCE =
  "Tell the user the files are still pointers. Download only from an LFS endpoint already trusted on this machine. If the endpoint is unverified, ask the user to approve it first. A moved .lfsconfig is not a trusted source.";

export interface ThreadHandoffOptionsResult {
  readonly options: ReadonlyArray<ThreadHandoffOption>;
  readonly transferKind: ThreadHandoffTransferKind;
  readonly transferReason?: string;
  readonly scratchNotice?: string;
  readonly sourceRepo?: ThreadHandoffSourceRepo;
}

export interface ThreadHandoffCallerAuthority {
  readonly canAutoClone?: boolean;
}

/**
 * Moves a thread to a linked environment with its conversation and git work. One copy stays
 * live: this one takes no turns while moving and only reads once moved; a failed move releases
 * it. An agent can only ask, with a card in its thread: the user accepts it and picks the
 * machine. Accepted mid-turn, it waits for the turn to end, and a message before then cancels.
 */
export class ThreadHandoff extends Context.Service<
  ThreadHandoff,
  {
    /** Where the thread can go: linked environments with a project of its repository. */
    readonly options: (
      threadId: ThreadId,
      authority?: ThreadHandoffCallerAuthority,
    ) => Effect.Effect<ReadonlyArray<ThreadHandoffOption>, ThreadHandoffError>;
    /** Same as `options`, plus the source thread's transfer classification for unlinked rows. */
    readonly optionsWithContext: (
      threadId: ThreadId,
      authority?: ThreadHandoffCallerAuthority,
    ) => Effect.Effect<ThreadHandoffOptionsResult, ThreadHandoffError>;
    /**
     * Shows a card in the calling agent's thread asking its user to move it. Nothing moves
     * until a client answers with `start`; `environmentId` is a suggestion the user may change.
     */
    readonly propose: (
      scope: McpInvocationContext.McpInvocationScope,
      input: {
        readonly environmentId?: EnvironmentId | undefined;
        readonly projectId?: ProjectId | undefined;
        readonly continuationPrompt?: string | undefined;
      },
    ) => Effect.Effect<
      { readonly environmentId?: EnvironmentId; readonly label?: string },
      ThreadHandoffError
    >;
    /**
     * Moves `threadId` to `environmentId`, for its user. With `turnItemId` it accepts that
     * request, and the thread moves once the asking turn ends. With `message` it moves after
     * everything queued and runs that message there as the user's own. Returns the move's state.
     */
    readonly start: (
      input: {
        readonly threadId: ThreadId;
        readonly environmentId: EnvironmentId;
        readonly projectId?: ProjectId | undefined;
        readonly scratch?: boolean | undefined;
        readonly conversationOnly?: boolean | undefined;
        readonly autoClone?: boolean | undefined;
        readonly turnItemId?: TurnItemId | undefined;
        readonly message?: OrchestrationV2ThreadHandoffMessage | undefined;
      },
      authority?: ThreadHandoffCallerAuthority,
    ) => Effect.Effect<OrchestrationV2ThreadHandoff, ThreadHandoffError>;
    /** Retries a failed move verbatim, preserving any server-held message and attachments. */
    readonly retry: (
      input: {
        readonly threadId: ThreadId;
        readonly handoffId: string;
      },
      authority?: ThreadHandoffCallerAuthority,
    ) => Effect.Effect<OrchestrationV2ThreadHandoff, ThreadHandoffError>;
    /**
     * Declines the request `turnItemId`, cancels a move still waiting for its turn to end, or
     * clears a failed one, so its notice closes on every client. For a move that failed,
     * `messageId` says the caller took its message back: the thread stops holding it and its files.
     */
    readonly cancel: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId?: TurnItemId | undefined;
      /** Only while this is still the move waiting; a newer one is left alone. */
      readonly handoffId?: string | undefined;
      readonly messageId?: MessageId | undefined;
      /** Preserve a departing move's carried message in `failed` state so mobile can retry it. */
      readonly keepMessage?: boolean | undefined;
    }) => Effect.Effect<void, ThreadHandoffError>;
    /**
     * Makes a thread that was moved here an ordinary thread of this environment, for a user
     * here: it arrived fenced when its link is below full access, since this environment
     * cannot tell that a person accepted the move there.
     */
    readonly adopt: (threadId: ThreadId) => Effect.Effect<void, ThreadHandoffError>;
    /** Runs moves whose turn ended, and settles any a restart cut short. */
    readonly start_: () => Effect.Effect<void, never, Scope.Scope>;
    /** Settles one thread's move now: what the follower does when its turn ends. */
    readonly settle: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/peer/handoff/ThreadHandoff") {}

const STILL_FENCED =
  "This thread arrived over a limited link. Its user here makes it a normal thread before it can move on.";

const SUBAGENTS_STILL_WORK =
  "Background subagents are still working in this thread. Move it once they finish, or stop them and move it: it brings their reports and, where it can, the files they changed so far.";

const MAX_SUBAGENTS_CARRIED = 500;
const MAX_SUBAGENT_REPORT_CHARS = 8_000;
const MAX_SUBAGENT_REPORTS_CHARS = 150_000;
const MAX_SUBAGENT_LISTING_CHARS = 190_000;

/** A branch name there for a subagent's work, distinct per move and per subagent checkout. */
const movedBranch = (handoffId: string, index: number, from: string | null) => {
  const slug = (from ?? "")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `${HandoffGit.MOVED_BRANCH_PREFIX}${handoffId.slice(0, 8)}/${index + 1}-${slug || "subagent"}`;
};

// An older peer can omit the group, but must not silently lose the branches.
const refusesArgument = (failure: OrchestratorMcpFailure, name: string) =>
  failure.code === "invalid_request" &&
  /^Invalid parameters for tool 't3_thread_import': Unknown arguments? (.+?)\. Accepted arguments: /
    .exec(failure.message)?.[1]
    ?.split(", ")
    .includes(`"${name}"`) === true;

/** An upload as `t3_attachment_prepare_upload` takes it, before its size is known. */
type UploadWithoutSize = AttachmentCreateUploadUrlInput extends infer Upload
  ? Upload extends unknown
    ? Omit<Upload, "sizeBytes">
    : never
  : never;

type ImportedAttachment = OrchestratorMcpThreadImportMessage["attachments"][number];
const isFileAttachment = Schema.is(ChatFileAttachment);
const isImageAttachment = Schema.is(ChatImageAttachment);

/**
 * How a sent attachment is uploaded there, and what the import then names it. A screenshot's
 * provenance stays here, as the import's schema leaves it out.
 */
const carriedAttachment = (
  attachment: ChatAttachment,
):
  | { readonly upload: UploadWithoutSize; readonly withId: (id: string) => ImportedAttachment }
  | undefined => {
  if (isFileAttachment(attachment)) {
    const { type, name, mimeType } = attachment;
    return { upload: { type, name, mimeType }, withId: (id) => ({ ...attachment, id }) };
  }
  if (!isImageAttachment(attachment)) return undefined;
  const { name, sizeBytes } = attachment;
  const mimeType = PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES.find(
    (supported) => supported === attachment.mimeType.toLowerCase(),
  );
  if (mimeType === undefined) return undefined;
  return {
    upload: { type: "image", name, mimeType },
    withId: (id) => ({ type: "image", id, name, mimeType, sizeBytes }),
  };
};

const updateThere = (label: string) => `Update mTalk on ${label} to move a thread with a message.`;
const updateForNoProject = (label: string) => `Update mTalk on ${label} to move this thread.`;

const fromRemote = (cause: OrchestratorMcpFailure) =>
  new ThreadHandoffError({
    reason: "failed",
    message: refusesArgument(cause, "subagentBranches")
      ? "Update mTalk on the other machine before moving a thread with subagent branches."
      : cause.message,
    cause,
  });

const checkoutReport = (moved: HandoffGit.HandoffExtra | undefined) => {
  if (moved === undefined) return undefined;
  if (moved.pushedCommit) return `Its work is on the remote at commit ${moved.pushedCommit}.`;
  if (moved.left) return `The work in its own checkout stayed on that machine. ${moved.left}`;
  if (moved.commit === null) return undefined;
  const where = `The work from its own checkout is here as the branch ${moved.branch}`;
  if (moved.separateIndex) {
    return `${where}. Its last commit holds the working tree and its parent holds the staged version.`;
  }
  return moved.uncommitted
    ? `${where}, whose last commit holds what was uncommitted when the thread moved.`
    : `${where}.`;
};

// History selection keeps or drops whole messages. Keep the branch inventory newest
// and split on report boundaries so long reports cannot crowd out every other one.
const reportMessages = (summary: string, sections: ReadonlyArray<string>) => {
  const reports = [summary];
  let bytes = Buffer.byteLength(JSON.stringify(summary));
  for (const section of sections) {
    const size = Buffer.byteLength(JSON.stringify(section)) + 4;
    if (bytes + size > 12_000) {
      reports.push(section);
      bytes = size;
    } else {
      reports[reports.length - 1] += `\n\n${section}`;
      bytes += size;
    }
  }
  return reports;
};

const make = Effect.gen(function* () {
  const handoffs = yield* Scope.Scope;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const git = yield* HandoffGit.HandoffGit;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const claimServices = Effect.provide(
    yield* Effect.context<
      ServerConfig.ServerConfig | FileSystem.FileSystem | DocumentText.DocumentText
    >(),
  );
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );

  /** A machine too old to run a moved message would drop it, so the move is refused. */
  const requireMoveWithMessage = (environmentId: EnvironmentId, label: string) =>
    links.resolve(environmentId).pipe(
      Effect.mapError(
        (error) => new ThreadHandoffError({ reason: "failed", message: error.message }),
      ),
      Effect.flatMap((there) =>
        there.capabilities.threadMoveWithMessage === true
          ? Effect.void
          : Effect.fail(new ThreadHandoffError({ reason: "refused", message: updateThere(label) })),
      ),
    );

  /** A machine too old for No project / conversation-only moves cannot isolate them safely. */
  const requireNoProjectHandoff = (environmentId: EnvironmentId, label: string) =>
    links.resolve(environmentId).pipe(
      Effect.mapError(
        (error) => new ThreadHandoffError({ reason: "failed", message: error.message }),
      ),
      Effect.flatMap((there) =>
        there.capabilities.threadHandoffNoProject === true
          ? Effect.void
          : Effect.fail(
              new ThreadHandoffError({ reason: "refused", message: updateForNoProject(label) }),
            ),
      ),
    );

  type WorkspaceClassification =
    | { readonly kind: "reserved_app"; readonly reason: string }
    | {
        readonly kind: "scratch";
        readonly cwd: string | undefined;
        readonly scratchNotice: string | undefined;
      }
    | { readonly kind: "packable_git"; readonly cwd: string }
    | { readonly kind: "unborn_git"; readonly cwd: string }
    | { readonly kind: "non_git"; readonly cwd: string }
    | { readonly kind: "missing_folder"; readonly reason: string }
    | { readonly kind: "git_error"; readonly reason: string };

  const classifyWorkspace = Effect.fn("ThreadHandoff.classifyWorkspace")(function* (
    thread: {
      readonly projectId: ProjectId;
      readonly worktreePath: string | null;
    },
    opts?: { readonly inspectScratch?: boolean },
  ) {
    if (thread.projectId === MTALK_APP_PROJECT_ID) {
      return {
        kind: "reserved_app",
        reason: "Your mTalk App stays on this machine, so it cannot move.",
      } satisfies WorkspaceClassification;
    }
    const project = yield* projects.getById(thread.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    const cwd = thread.worktreePath ?? project?.workspaceRoot;
    // Check scratch before git: a user who ran `git init` inside scratch still moves as No project.
    if (yield* managedFolders.isScratchProject(thread.projectId)) {
      const perThreadDir =
        cwd !== undefined && project !== undefined && cwd !== project.workspaceRoot
          ? cwd
          : undefined;
      const inspected =
        opts?.inspectScratch === true && perThreadDir !== undefined
          ? yield* Effect.tryPromise({
              try: () => inspectScratchFolder(perThreadDir),
              catch: () => undefined,
            }).pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
      return {
        kind: "scratch",
        cwd: perThreadDir,
        scratchNotice: inspected?.notice,
      } satisfies WorkspaceClassification;
    }
    if (cwd === undefined) {
      return {
        kind: "missing_folder",
        reason: "This thread has no folder on disk, so it cannot move.",
      } satisfies WorkspaceClassification;
    }
    const inspection = yield* git.inspectFolder(cwd);
    switch (inspection.kind) {
      case "packable_git":
        return { kind: "packable_git", cwd } satisfies WorkspaceClassification;
      case "unborn_git":
        return { kind: "unborn_git", cwd } satisfies WorkspaceClassification;
      case "non_git":
        return { kind: "non_git", cwd } satisfies WorkspaceClassification;
      case "missing_folder":
        return {
          kind: "missing_folder",
          reason: inspection.reason,
        } satisfies WorkspaceClassification;
      case "git_error":
        return { kind: "git_error", reason: inspection.reason } satisfies WorkspaceClassification;
    }
  });

  /** The thread's agent, acting on its own behalf there through the link. */
  const scopeFor = (thread: {
    readonly id: ThreadId;
    readonly providerInstanceId: string;
  }): McpInvocationContext.McpThreadInvocationScope => ({
    environmentId: hereId,
    requestNamespace: `handoff:${thread.id}`,
    thread: {
      threadId: thread.id,
      providerSessionId: `handoff:${thread.id}`,
      providerInstanceId: thread.providerInstanceId as never,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  /**
   * Changes the thread's move only while it is still `from`, the move the caller read, so a
   * late step of one move never ends or replaces a newer one.
   */
  const setHandoff = (
    threadId: ThreadId,
    from: Pick<OrchestrationV2ThreadHandoff, "state" | "handoffId"> | null,
    handoff: OrchestrationV2ThreadHandoff | null,
    step: string,
    acceptRequestId?: TurnItemId,
    rejectIfConfirmingImport?: boolean,
  ) =>
    threads
      .dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make(
          `command:handoff:${threadId}:${handoff?.handoffId ?? from?.handoffId ?? "clear"}:${step}`,
        ),
        threadId,
        expected: from?.state ?? null,
        ...(from === null ? {} : { expectedHandoffId: from.handoffId }),
        ...(rejectIfConfirmingImport === true ? { rejectIfConfirmingImport: true } : {}),
        handoff,
        ...(acceptRequestId === undefined ? {} : { acceptRequestId }),
      })
      .pipe(
        Effect.asVoid,
        Effect.mapError(
          (error) =>
            new ThreadHandoffError({
              reason: "refused",
              message: userFacingDispatchErrorMessage(error) ?? error.message,
            }),
        ),
      );

  /** A move that ended without leaving; a message it carried goes back to the user. */
  const failedWith = (
    handoff: Extract<OrchestrationV2ThreadHandoff, { state: "pending" | "departing" }>,
    lastError: string,
  ): Extract<OrchestrationV2ThreadHandoff, { readonly state: "failed" }> => ({
    state: "failed",
    handoffId: handoff.handoffId,
    environmentId: handoff.environmentId,
    label: handoff.label,
    lastError,
    ...(handoff.message === undefined ? {} : { message: handoff.message }),
    ...(handoff.projectId === undefined ? {} : { projectId: handoff.projectId }),
    ...(handoff.scratch === true ? { scratch: true as const } : {}),
    ...(handoff.conversationOnly === true ? { conversationOnly: true as const } : {}),
    ...(handoff.autoClone === undefined ? {} : { autoClone: handoff.autoClone }),
  });

  /**
   * Ends a move as failed. An agent whose request the user accepted ended its turn to wait for
   * the move, so it is woken with the reason, as a link request's answer wakes its agent.
   */
  const failMove = Effect.fnUntraced(function* (
    threadId: ThreadId,
    from: Pick<OrchestrationV2ThreadHandoff, "state" | "handoffId">,
    failed: Extract<OrchestrationV2ThreadHandoff, { readonly state: "failed" }>,
  ) {
    yield* setHandoff(threadId, from, failed, "failed");
    yield* Effect.gen(function* () {
      const records = yield* threads.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["handoff_request"],
        messageRoles: [],
      });
      const asked = records.turnItems.some(
        (item) =>
          item.type === "handoff_request" &&
          item.acceptedHandoffId === failed.handoffId &&
          item.failure !== undefined,
      );
      if (!asked || records.thread.archivedAt !== null || records.thread.deletedAt !== null) {
        return;
      }
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:handoff:${threadId}:${failed.handoffId}:tell-agent`),
        threadId,
        messageId: MessageId.make(`message:handoff-failed:${failed.handoffId}`),
        text: `The user accepted moving this thread to ${failed.label}, but the move failed: ${failed.lastError} The thread stays here.`,
        notification: {
          source: { kind: "background_task" },
          outcome: "failed",
          summary: `Could not move to ${failed.label}`,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }).pipe(Effect.ignoreCause({ log: true }));
  });

  const canonicalPath = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));

  const sourceRepoOf = Effect.fn("ThreadHandoff.sourceRepoOf")(function* (projectId: ProjectId) {
    const here = yield* projects.getById(projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    if (here === undefined) return { key: undefined, cloneable: undefined };
    const identity = yield* repositoryIdentities
      .resolve(here.workspaceRoot)
      .pipe(Effect.orElseSucceed(() => null));
    if (identity === null) return { key: undefined, cloneable: undefined };
    const key = repositoryGroupingKeyOf(identity);
    const rawUrl = identity.origin?.remoteUrl ?? identity.locator.remoteUrl;
    const sanitizedUrl = withoutRemoteUrlCredentials(rawUrl).trim();
    const repoSlug = fleetRepositoryIdentity(identity).repository ?? key;
    if (!isSafeHandoffCloneUrl(sanitizedUrl) || repoSlug === undefined) {
      return { key, cloneable: undefined };
    }
    const subdirectory =
      identity.rootPath !== undefined &&
      (yield* canonicalPath(here.workspaceRoot)) !== (yield* canonicalPath(identity.rootPath));
    return {
      key,
      cloneable: {
        repository: repoSlug,
        remoteUrl: sanitizedUrl,
        title: here.title,
        ...(subdirectory ? { subdirectory: true as const } : {}),
      } satisfies ThreadHandoffSourceRepo,
    };
  });

  /**
   * The thread's mode there: its own, lowered to the most its link allows. The other
   * environment refuses a broader one outright, which would fail the whole move.
   */
  const modeWithinLink = (environmentId: EnvironmentId, mode: RuntimeMode) =>
    links.get(environmentId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
      Effect.map((link) =>
        link === undefined ||
        link.access === "read-only" ||
        runtimeModeRank(mode) <= runtimeModeRank(link.access)
          ? mode
          : link.access,
      ),
    );

  const inspectRemoteProject = Effect.fn("ThreadHandoff.inspectRemoteProject")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    projectId: ProjectId,
    opts: {
      readonly mode: "packable_git" | "scratch" | "non_git" | "unborn_git";
      readonly supportsNoProject: boolean;
      readonly supportsAutoClone?: boolean;
      readonly linkAccess?: AuthMcpClientAccess;
      readonly canAutoClone?: boolean;
      readonly label?: string;
    } = { mode: "packable_git", supportsNoProject: false },
  ) {
    const sourceRepo =
      opts.mode === "scratch" || opts.mode === "non_git"
        ? { key: undefined, cloneable: undefined }
        : yield* sourceRepoOf(projectId);
    const key = sourceRepo.key;
    if (opts.mode === "packable_git" && key === undefined) {
      return {
        projectId: null,
        projectSelectionRequired: true,
        reason: opts.label
          ? `This repository has no remote URL that ${opts.label} can clone. Push it to a remote first.`
          : "Choose the destination project for this thread.",
      } as const;
    }
    const matchesById = new Map<ProjectId, ThreadHandoffProjectChoice>();
    const archivedMatchesById = new Map<ProjectId, ThreadHandoffProjectChoice>();
    const activeChoices: Array<ThreadHandoffProjectChoice> = [];
    let scratchProject: ThreadHandoffProjectChoice | undefined;
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page: {
        readonly projects: ReadonlyArray<
          Omit<ThreadHandoffProjectChoice, "isScratch"> & {
            readonly repositoryIdentity?:
              | {
                  readonly canonicalKey: string;
                  readonly origin?: { readonly canonicalKey: string } | null | undefined;
                }
              | null
              | undefined;
            readonly isScratch?: true | undefined;
            readonly cloning?: true | undefined;
            readonly archivedAt?: string | null | undefined;
          }
        >;
        readonly nextCursor: number | null;
      } = yield* forwarding
        .call(scope, ProjectToolkit.tools.t3_project_list, environmentId, { limit: 100, cursor })
        .pipe(Effect.mapError(fromRemote));
      for (const listed of page.projects) {
        const { id, title, workspaceRoot, repositoryIdentity, isScratch, cloning, archivedAt } =
          listed;
        if (id === MTALK_APP_PROJECT_ID) continue;
        // Skip unfinished clones even if their git remote already resolved, so handoff joins
        // them through ensureRepo instead of failing at import while the clone is still running.
        if (cloning === true) continue;
        const choice: ThreadHandoffProjectChoice = {
          id,
          title,
          workspaceRoot,
          ...(isScratch === true ? { isScratch: true as const } : {}),
        };
        if (isScratch === true && archivedAt == null) {
          scratchProject = choice;
        }
        if (archivedAt == null) {
          if (isScratch !== true || opts.supportsNoProject) {
            activeChoices.push(choice);
          }
        }
        const listedKey =
          repositoryIdentity == null
            ? undefined
            : (repositoryIdentity.origin?.canonicalKey ?? repositoryIdentity.canonicalKey);
        if (key !== undefined && listedKey === key) {
          if (archivedAt == null) {
            matchesById.set(id, choice);
          } else {
            archivedMatchesById.set(id, choice);
          }
        }
      }
      cursor = page.nextCursor;
    }
    if (opts.mode === "scratch") {
      return {
        projectId: scratchProject?.id ?? null,
        targetScratch: true as const,
        reason: null,
      } as const;
    }
    const matches = [...matchesById.values()];
    if (opts.mode === "non_git" || opts.mode === "unborn_git") {
      activeChoices.sort((a, b) => Number(b.isScratch === true) - Number(a.isScratch === true));
      if (opts.mode === "unborn_git" && matches.length === 1) {
        return {
          projectId: matches[0]!.id,
          conversationOnly: true as const,
          reason: null,
          ...(activeChoices.length > 0 ? { projectChoices: activeChoices } : {}),
        } as const;
      }
      return {
        projectId: null,
        projectSelectionRequired: true,
        conversationOnly: true as const,
        reason: "Choose the destination project for this thread.",
        ...(activeChoices.length > 0 ? { projectChoices: activeChoices } : {}),
        ...(opts.supportsNoProject && scratchProject === undefined
          ? { scratchChoiceAvailable: true as const }
          : {}),
      } as const;
    }
    if (matches.length === 1) return { projectId: matches[0]!.id, reason: null } as const;
    if (
      matches.length === 0 &&
      archivedMatchesById.size <= 1 &&
      opts.supportsAutoClone === true &&
      opts.linkAccess === "full-access" &&
      opts.canAutoClone !== false &&
      sourceRepo.cloneable !== undefined &&
      sourceRepo.cloneable.subdirectory !== true
    ) {
      const preview = yield* forwarding
        .call(scope, FleetToolkit.tools.mtalk_handoff_preview_clone, environmentId, {
          repository: sourceRepo.cloneable.repository,
          remoteUrl: sourceRepo.cloneable.remoteUrl,
        })
        .pipe(Effect.option);
      if (Option.isSome(preview)) {
        const autoClone: ThreadHandoffAutoCloneOption = {
          repository: sourceRepo.cloneable.repository,
          remoteUrl: sourceRepo.cloneable.remoteUrl,
          destinationPath: preview.value.destinationPath,
          displayPath: preview.value.displayPath,
          title: sourceRepo.cloneable.title,
          ...(preview.value.archivedHasUsableCheckout === true
            ? { restoredArchived: true as const }
            : {}),
        };
        return {
          projectId: null,
          // Keep projectSelectionRequired for older clients that do not understand autoClone;
          // updated clients bypass project selection whenever autoClone is present.
          projectSelectionRequired: true,
          reason: null,
          autoClone,
        } as const;
      }
    }
    const noCloneableRemote =
      matches.length === 0 && sourceRepo.cloneable === undefined && opts.label !== undefined;
    return {
      projectId: null,
      projectSelectionRequired: true,
      reason:
        matches.length === 0
          ? noCloneableRemote
            ? `This repository has no remote URL that ${opts.label} can clone. Push it to a remote first.`
            : `No project there has this repository (${key}). Add it there first.`
          : `Several projects there have this repository; pick one: ${matches.map((p) => p.title).join(", ")}.`,
      ...(matches.length > 1 ? { projectChoices: matches } : {}),
    } as const;
  });

  /** The project there with this thread's repository, or the one named. */
  const remoteProject = Effect.fn("ThreadHandoff.remoteProject")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    projectId: ProjectId,
    requested: ProjectId | undefined,
    opts?: {
      readonly mode: "packable_git" | "scratch" | "non_git" | "unborn_git";
      readonly supportsNoProject: boolean;
    },
  ) {
    if (requested !== undefined) return requested;
    const match = yield* inspectRemoteProject(scope, environmentId, projectId, opts);
    if (match.projectId !== null) return match.projectId;
    return yield* new ThreadHandoffError({
      reason: "project_required",
      message: match.reason ?? "Choose the destination project for this thread.",
    });
  });

  /** The thread's subagents, newest last, each with the thread it ran in. */
  const subagentsOf = Effect.fn("ThreadHandoff.subagentsOf")(function* (threadId: ThreadId) {
    const { subagents } = yield* threads
      .getThreadRecords(threadId, ["subagents"])
      .pipe(Effect.orElseSucceed(() => ({ subagents: [] })));
    const listed = yield* Effect.forEach(
      subagents.slice(-MAX_SUBAGENTS_CARRIED),
      (subagent) =>
        (subagent.childThreadId === null
          ? Effect.undefined
          : threads
              .getThreadRecords(
                subagent.childThreadId,
                subagent.result?.trim() ? [] : ["messages"],
                {
                  messageRoles: ["assistant"],
                  recentMessageLimit: 1,
                },
              )
              .pipe(Effect.orElseSucceed(() => undefined))
        ).pipe(
          Effect.map((records) => ({
            subagent,
            child: records?.thread,
            last: records?.messages?.at(-1)?.text.trim().slice(0, MAX_SUBAGENT_REPORT_CHARS),
          })),
        ),
      { concurrency: 8 },
    );
    return { listed, unlisted: subagents.length - listed.length };
  });

  /**
   * What the thread's subagents were asked and last reported, and where the work from their
   * own checkouts is now. They stay here, and the agent that continues there cannot ask this
   * machine for them.
   */
  const subagentReports = (
    { listed, unlisted }: Effect.Success<ReturnType<typeof subagentsOf>>,
    extras: ReadonlyArray<HandoffGit.HandoffExtra>,
  ) => {
    if (listed.length === 0 && extras.length === 0) return [];
    const work = new Map(extras.map((extra) => [extra.cwd, extra]));
    let budget = MAX_SUBAGENT_REPORTS_CHARS;
    let listing = 0;
    let unfit = 0;
    const sections: Array<string> = [];
    // Newest first: when there are too many to carry in full, the older ones keep one line.
    for (const { subagent, child, last } of listed.toReversed()) {
      const moved = child?.worktreePath == null ? undefined : work.get(child.worktreePath);
      const heading = `${(subagent.title ?? child?.title ?? "Subagent").slice(0, 200)} (${subagent.status})`;
      const where = checkoutReport(moved);
      const task = subagent.prompt.trim();
      const said =
        subagent.result?.trim() || last || subagent.progress?.trim() || "It reported nothing.";
      const section =
        budget > 0
          ? [
              `## ${heading}`,
              `Task: ${task.slice(0, 2_000)}`,
              ...(where === undefined ? [] : [where]),
              said.slice(0, MAX_SUBAGENT_REPORT_CHARS),
            ].join("\n\n")
          : [`- ${heading}`, `Task: ${task.slice(0, 100)}`, `Report: ${said.slice(0, 160)}`, where]
              .filter(Boolean)
              .join(" ")
              .replace(/\s+/g, " ");
      if (listing + section.length > MAX_SUBAGENT_LISTING_CHARS) {
        unfit++;
        continue;
      }
      budget -= section.length;
      listing += section.length + 2;
      sections.push(section);
    }
    const branches = extras.flatMap((extra) =>
      extra.commit === null ? [] : [extra.branch + (extra.lfs ? " (Git LFS pointers)" : "")],
    );
    const missing = extras.flatMap((extra) =>
      extra.cwd === undefined && extra.left ? [`${extra.branch} stayed behind. ${extra.left}`] : [],
    );
    const names = branches.join(", ");
    const summary = [
      "Subagents this thread started before it moved stayed on the source machine. Their reports are in the imported conversation.",
      ...(names
        ? [
            names.length <= 4_000
              ? `Branches carried by this move: ${names}.`
              : `This move carried ${branches.length} branches. List them with git branch --list 't3code/moved/*'.`,
          ]
        : []),
      ...(missing.length
        ? [`${missing.length} previously carried branches did not move this time.`]
        : []),
      ...(unlisted + unfit > 0 ? [`${unlisted + unfit} earlier subagents are not listed.`] : []),
    ].join("\n\n");
    const inventory = names.length > 4_000 ? branches.map((branch) => `- ${branch}`) : [];
    return reportMessages(summary, [...sections, ...missing, ...inventory]);
  };

  const conversation = (threadId: ThreadId, reports: ReadonlyArray<string>) =>
    threads
      .getThreadRecords(threadId, ["messages"], {
        messageRoles: ["user", "assistant"],
        recentMessageLimit: 2_000,
      })
      .pipe(
        Effect.flatMap((records) =>
          DateTime.now.pipe(
            Effect.map((now) => {
              const chunks: Array<OrchestratorMcpImportedMessage> = reports.map((text) => ({
                role: "assistant",
                text,
                createdAt: DateTime.formatIso(now),
              }));
              const messages: Array<OrchestratorMcpImportedMessage> = [];
              let bytes = chunks.reduce(
                (sum, message) => sum + Buffer.byteLength(JSON.stringify(message)) + 1,
                0,
              );
              for (const message of records.messages.toReversed()) {
                if (messages.length + chunks.length === 2_000) break;
                if (
                  message.streaming ||
                  message.notification !== undefined ||
                  message.delegatedCompletion !== undefined ||
                  message.text.trim() === ""
                )
                  continue;
                const imported = {
                  role: message.role === "user" ? ("user" as const) : ("assistant" as const),
                  text: message.text.slice(0, 200_000),
                  createdAt: DateTime.formatIso(message.createdAt),
                };
                bytes += Buffer.byteLength(JSON.stringify(imported)) + 1;
                if (bytes > 4 * 1024 * 1024) break;
                messages.push(imported);
              }
              if (chunks.length > 0) {
                // Both import budgets favor recent messages. Keep the last exchange after the reports.
                const user = messages.findIndex((message) => message.role === "user");
                const assistant = messages.findIndex((message) => message.role === "assistant");
                messages.splice(Math.max(user, assistant) + 1, 0, ...chunks);
              }
              return messages.reverse();
            }),
          ),
        ),
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "failed",
              message: "The conversation could not be read.",
              cause,
            }),
        ),
      );

  /** Uploads a file there through its signed upload route; returns its pending upload id. */
  const upload = Effect.fn("ThreadHandoff.upload")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    file: {
      readonly path: string;
      /** The upload as the tool takes it; its size is the file's. */
      readonly upload: UploadWithoutSize;
      readonly unreadable: string;
    },
  ) {
    const bytes = yield* fileSystem
      .readFile(file.path)
      .pipe(
        Effect.mapError(
          (cause) => new ThreadHandoffError({ reason: "failed", message: file.unreadable, cause }),
        ),
      );
    const prepared = yield* forwarding
      .call(scope, AttachmentToolkit.tools.t3_attachment_prepare_upload, environmentId, {
        upload: { ...file.upload, sizeBytes: bytes.byteLength },
      })
      .pipe(Effect.mapError(fromRemote));
    const resolved = yield* links
      .resolve(environmentId)
      .pipe(
        Effect.mapError(
          (error) => new ThreadHandoffError({ reason: "failed", message: error.message }),
        ),
      );
    const response = yield* httpClient
      .execute(
        HttpClientRequest.post(`${resolved.url}${prepared.relativeUrl}`).pipe(
          HttpClientRequest.setBody(HttpBody.uint8Array(bytes, file.upload.mimeType)),
        ),
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "failed",
              message: "The linked environment stopped answering mid-upload.",
              cause,
            }),
        ),
      );
    if (response.status !== 204) {
      // The route answers a refusal with its reason as text.
      const detail = (yield* response.text.pipe(Effect.orElseSucceed(() => ""))).trim();
      return yield* new ThreadHandoffError({
        reason: "failed",
        message: `The linked environment refused the upload (HTTP ${response.status})${
          detail === "" ? "." : `: ${detail.slice(0, 300)}`
        }`,
      });
    }
    return prepared.attachmentId;
  });

  /** The message as the import carries it, its attachments uploaded there first. */
  const carryMessage = Effect.fn("ThreadHandoff.carryMessage")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    message: OrchestrationV2ThreadHandoffMessage,
  ) {
    const attachments = yield* Effect.forEach(message.attachments, (attachment) =>
      Effect.gen(function* () {
        const path = resolveAttachmentPath({
          attachmentsDir: serverConfig.attachmentsDir,
          attachment,
        });
        const unreadable = `The attachment ${attachment.name} could not be read. Attach it again.`;
        const carried = carriedAttachment(attachment);
        if (path === null || carried === undefined) {
          return yield* new ThreadHandoffError({ reason: "failed", message: unreadable });
        }
        const id = yield* upload(scope, environmentId, {
          path,
          upload: carried.upload,
          unreadable,
        });
        return carried.withId(id);
      }),
    );
    const context = remapComposerContextAttachments(
      message.context,
      message.attachments,
      attachments,
    );
    return {
      text: message.text,
      attachments,
      ...(context === undefined ? {} : { context }),
    } satisfies OrchestratorMcpThreadImportMessage;
  });

  /** The move itself, from `departing`: package, send, import, then mark departed. */
  const recovering = new Map<ThreadId, string>();
  const departOnce = Effect.fn("ThreadHandoff.depart")(function* (
    thread: OrchestrationV2AppThread,
    initialHandoff: Extract<OrchestrationV2ThreadHandoff, { state: "departing" }>,
  ) {
    let handoff = initialHandoff;
    const threadId = thread.id;
    const stopRecovering = () => {
      if (recovering.get(threadId) === handoff.handoffId) recovering.delete(threadId);
    };
    let uncertain = handoff.confirmingImport === true;
    if (uncertain) recovering.set(threadId, handoff.handoffId);
    const scope = scopeFor(thread);
    const result = yield* Effect.gen(function* () {
      const targetScratch = handoff.scratch === true;
      const conversationOnly = handoff.conversationOnly === true;
      const isNoProjectMove = targetScratch && !conversationOnly;
      let autoClonedFresh = false;
      let restoredArchived = false;
      if (
        handoff.autoClone !== undefined &&
        handoff.projectId === undefined &&
        handoff.confirmingImport !== true
      ) {
        const resolved = yield* links
          .resolve(handoff.environmentId)
          .pipe(
            Effect.mapError(
              (error) => new ThreadHandoffError({ reason: "failed", message: error.message }),
            ),
          );
        if (resolved.link.access !== "full-access") {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: `Auto-cloning on ${handoff.label} requires a full-access link.`,
          });
        }
        if (resolved.capabilities.threadHandoffAutoClone !== true) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: `Update mTalk on ${handoff.label} to auto-clone repositories during handoff.`,
          });
        }
        const cloneSpec = handoff.autoClone;
        let ensured: {
          readonly status: "already_present" | "cloned" | "cloning";
          readonly projectId: ProjectId;
          readonly restoredArchived?: true | undefined;
        } | null = null;
        let sawCloning = false;
        for (let attempt = 0; attempt < 600; attempt += 1) {
          const step = yield* forwarding
            .call(scope, FleetToolkit.tools.mtalk_handoff_ensure_repo, handoff.environmentId, {
              repository: cloneSpec.repository,
              remoteUrl: cloneSpec.remoteUrl,
              title: cloneSpec.title,
              ...(attempt > 0 ? { poll: true } : {}),
            })
            .pipe(Effect.mapError(fromRemote));
          if (step.status !== "cloning") {
            ensured = step;
            break;
          }
          sawCloning = true;
          yield* Effect.sleep(Duration.millis(1_500));
        }
        if (ensured === null) {
          return yield* new ThreadHandoffError({
            reason: "failed",
            message: `Cloning ${cloneSpec.title} on ${handoff.label} timed out.`,
          });
        }
        autoClonedFresh =
          (ensured.status === "cloned" || sawCloning) && ensured.restoredArchived !== true;
        restoredArchived = ensured.restoredArchived === true;
        // Persist resolved projectId BEFORE confirmingImport while preserving message & attachments.
        const resolvedHandoff: Extract<OrchestrationV2ThreadHandoff, { state: "departing" }> = {
          ...handoff,
          projectId: ensured.projectId,
          phase: "moving",
        };
        yield* setHandoff(threadId, handoff, resolvedHandoff, "cloned");
        handoff = resolvedHandoff;
      }
      const projectId =
        targetScratch && handoff.projectId === undefined
          ? undefined
          : yield* remoteProject(scope, handoff.environmentId, thread.projectId, handoff.projectId);
      const project = yield* projects.getById(thread.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const cwd = thread.worktreePath ?? project?.workspaceRoot;
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-handoff-" }).pipe(
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "failed",
              message: "No temp space for the move.",
              cause,
            }),
        ),
      );
      const subagents = yield* subagentsOf(threadId);
      const skipGitPack = isNoProjectMove || conversationOnly;
      // Re-check queued conversation-only moves before first import so a turn that created
      // the first Git commit does not silently drop code.
      if (conversationOnly && handoff.confirmingImport !== true) {
        const rechecked = yield* classifyWorkspace(thread);
        if (rechecked.kind === "packable_git") {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "This folder now has Git commits. Move it again to bring its code along.",
          });
        }
        if (
          rechecked.kind === "reserved_app" ||
          rechecked.kind === "missing_folder" ||
          rechecked.kind === "git_error"
        ) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: rechecked.reason,
          });
        }
      }
      // The other repositories the thread works in: its task folder's worktrees, or the
      // project's folders when it runs in the project folder itself. A retry confirming an
      // import skips them: the attempt that sent it already found them clean.
      const taskFolder =
        skipGitPack || thread.worktreePath === null || handoff.confirmingImport === true
          ? null
          : yield* taskFolders
              .find(thread.worktreePath)
              .pipe(
                Effect.mapError(
                  (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
                ),
              );
      const trackedFolders =
        skipGitPack || handoff.confirmingImport === true
          ? []
          : taskFolder !== null
            ? taskFolder.repositories.map(({ worktreePath, name }) => ({
                path: worktreePath,
                name,
              }))
            : project !== undefined && cwd === project.workspaceRoot
              ? yield* projectFolders({
                  workspaceRoot: project.workspaceRoot,
                  trackedFolders: project.trackedFolders ?? [],
                }).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                )
              : [];
      const checkouts = new Map<string, string>();
      if (!skipGitPack) {
        for (const { child } of subagents.listed.toReversed()) {
          if (
            child?.worktreePath != null &&
            child.worktreePath !== cwd &&
            !checkouts.has(child.worktreePath)
          ) {
            checkouts.set(
              child.worktreePath,
              movedBranch(handoff.handoffId, checkouts.size, child.branch),
            );
          }
        }
      }
      const requested = skipGitPack
        ? []
        : [
            ...(thread.movedSubagentBranches ?? []).map((branch) => ({ branch })),
            ...[...checkouts].map(([cwd, branch]) => ({ cwd, branch })),
          ];
      // A retry still confirms the import it sent when the checkout is gone since.
      const orSentBundle = <E>(error: E) =>
        handoff.sentBundle === undefined ? Effect.fail(error) : Effect.undefined;
      const packed =
        skipGitPack || cwd === undefined
          ? undefined
          : yield* git
              .pack({
                cwd,
                handoffId: handoff.handoffId,
                outDir: tempDir,
                trackedFolders,
                extras: requested,
              })
              .pipe(
                // A folder outside git is refused too: moving only the conversation leaves its files behind.
                Effect.mapError(
                  (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
                ),
                Effect.catch(orSentBundle),
              );
      if (handoff.message !== undefined) {
        yield* requireMoveWithMessage(handoff.environmentId, handoff.label);
      }
      if (targetScratch || conversationOnly) {
        yield* requireNoProjectHandoff(handoff.environmentId, handoff.label);
      }
      const uploaded =
        packed === undefined
          ? undefined
          : yield* upload(scope, handoff.environmentId, {
              path: packed.bundlePath,
              upload: {
                type: "file",
                name: `${packed.snapshot.slice(0, 12)}.bundle`,
                mimeType: "application/x-git-bundle",
              },
              unreadable: "The bundle could not be read.",
            }).pipe(
              Effect.map((attachmentId) => ({
                attachmentId,
                branch: packed.branch,
                tip: packed.tip,
                snapshot: packed.snapshot,
              })),
              Effect.catch(orSentBundle),
            );
      const bundle = uploaded ?? handoff.sentBundle;
      let scratchSkipNotice: string | undefined;
      let uploadedScratchArchive: { readonly attachmentId: string } | undefined;
      // Mirror `orSentBundle`: re-pack and re-upload on retry so a spent/lost pending upload
      // recovers cleanly, falling back to `sentScratchArchive` only if packing or upload fails.
      const orSentScratch = <E>(error: E) =>
        handoff.sentScratchArchive === undefined ? Effect.fail(error) : Effect.undefined;
      if (
        isNoProjectMove &&
        (handoff.confirmingImport !== true || handoff.sentScratchArchive !== undefined) &&
        cwd !== undefined &&
        project !== undefined &&
        cwd !== project.workspaceRoot
      ) {
        const packedScratch = yield* Effect.tryPromise({
          try: () => packScratchFolder(cwd, path.join(tempDir, "scratch.gz")),
          catch: (cause) =>
            new ThreadHandoffError({
              reason: "failed",
              message: cause instanceof Error ? cause.message : "Could not pack scratch files.",
            }),
        }).pipe(Effect.catch(orSentScratch));
        if (packedScratch !== undefined) {
          scratchSkipNotice = formatScratchSkipNotice(
            packedScratch.skipped,
            "the previous machine",
          );
          if (packedScratch.archivePath !== null) {
            uploadedScratchArchive = yield* upload(scope, handoff.environmentId, {
              path: packedScratch.archivePath,
              upload: {
                type: "file",
                name: "scratch.gz",
                mimeType: "application/gzip",
              },
              unreadable: "Scratch files could not be read.",
            }).pipe(
              Effect.map((attachmentId) => ({ attachmentId })),
              Effect.catch(orSentScratch),
            );
          }
        }
      }
      const scratchArchive = uploadedScratchArchive ?? handoff.sentScratchArchive;
      const extras = packed?.extras ?? [];
      const subagentBranches = extras.flatMap(({ branch, commit }) =>
        commit === null ? [] : [{ branch, commit }],
      );
      const continuation =
        handoff.continuationPrompt ??
        (conversationOnly
          ? "This thread was moved here with only its conversation; files from its previous folder stayed on the other machine. Continue where it left off."
          : isNoProjectMove
            ? scratchArchive !== undefined
              ? "This No project thread was moved here with its conversation and scratch files. Continue where it left off."
              : "This No project thread was moved here with its conversation. Continue where it left off."
            : bundle === undefined
              ? "This thread was moved here with its conversation. Continue where it left off."
              : DEFAULT_CONTINUATION);
      const extraNotice = [
        packed?.lfs
          ? `Git LFS files in this checkout arrived as pointers. ${LFS_DOWNLOAD_GUIDANCE}`
          : extras.some((extra) => extra.commit !== null && extra.lfs)
            ? `Some moved subagent branches contain Git LFS pointers. ${LFS_DOWNLOAD_GUIDANCE}`
            : "",
        scratchSkipNotice ?? "",
        autoClonedFresh
          ? "This repository was cloned automatically on this machine; Git-ignored files such as .env stayed on the previous machine."
          : restoredArchived
            ? "This thread restored an archived checkout of the repository on this machine."
            : "",
      ]
        .filter((part) => part !== "")
        .join(" ");
      const carried =
        handoff.message === undefined
          ? undefined
          : yield* carryMessage(scope, handoff.environmentId, handoff.message);
      const importArgs = {
        source: {
          environmentId: hereId,
          threadId,
          handoffId: handoff.handoffId,
        },
        ...(projectId === undefined ? {} : { projectId }),
        ...(targetScratch ? { scratch: true as const } : {}),
        ...(conversationOnly ? { conversationOnly: true as const } : {}),
        ...(scratchArchive === undefined ? {} : { scratchArchive }),
        title: thread.title,
        modelSelection: handoff.message?.modelSelection ?? thread.modelSelection,
        runtimeMode: yield* modeWithinLink(handoff.environmentId, thread.runtimeMode),
        interactionMode: thread.interactionMode,
        messages: yield* conversation(threadId, [
          ...subagentReports(subagents, extras),
          ...(carried !== undefined && extraNotice !== "" ? [extraNotice] : []),
        ]),
        ...(carried === undefined
          ? {
              continuationPrompt:
                extraNotice === ""
                  ? continuation.slice(0, 120_000)
                  : `${continuation.slice(0, 120_000 - extraNotice.length - 1)} ${extraNotice}`,
            }
          : { message: carried }),
        ...(subagentBranches.length === 0 ? {} : { subagentBranches }),
        ...(bundle === undefined ? {} : { bundle }),
      };
      const importWith = (args: typeof importArgs & { readonly group?: ThreadGroup }) =>
        forwarding.call(scope, ProjectToolkit.tools.t3_thread_import, handoff.environmentId, args);
      const group = thread.group;
      const importThere = group
        ? importWith({ ...importArgs, group }).pipe(
            Effect.catchIf(
              (error) =>
                refusesArgument(error, "group") && !refusesArgument(error, "subagentBranches"),
              () => importWith(importArgs),
            ),
          )
        : importWith(importArgs);
      // Persist the fence before sending an import whose reply may be lost.
      if (handoff.confirmingImport !== true) {
        yield* setHandoff(
          threadId,
          handoff,
          {
            ...handoff,
            confirmingImport: true,
            ...(bundle === undefined ? {} : { sentBundle: bundle }),
            ...(scratchArchive === undefined ? {} : { sentScratchArchive: scratchArchive }),
          },
          "confirming-import",
        ).pipe(
          Effect.tap(() => Effect.sync(() => recovering.set(threadId, handoff.handoffId))),
          Effect.uninterruptible,
        );
      }
      const reply = yield* Effect.result(importThere);
      if (reply._tag === "Success") return reply.success;
      if (reply.failure.code !== "orchestration_error") {
        // A retried import returns the thread an earlier one created, so a refusal means none landed.
        uncertain = false;
        return yield* fromRemote(reply.failure);
      }
      uncertain = true;
      return yield* importThere.pipe(Effect.mapError(() => fromRemote(reply.failure)));
    }).pipe(Effect.scoped, Effect.result);
    if (result._tag === "Failure") {
      if (uncertain) return yield* result.failure;
      yield* failMove(threadId, handoff, failedWith(handoff, result.failure.message));
      stopRecovering();
      return yield* result.failure;
    }
    const departed: OrchestrationV2ThreadHandoff = {
      state: "departed",
      handoffId: handoff.handoffId,
      environmentId: handoff.environmentId,
      label: handoff.label,
      threadId: result.success.threadId,
    };
    yield* setHandoff(threadId, handoff, departed, "departed");
    stopRecovering();
    return departed;
  });

  // A turn ending mid-move, or the startup sweep, would otherwise pack and send a second time.
  const departing = new Set<string>();
  const departFibers = new Map<string, Fiber.Fiber<unknown, unknown>>();
  const depart = Effect.fn("ThreadHandoff.departCurrent")(function* (threadId: ThreadId) {
    const { thread } = yield* threads.getThreadRecords(threadId, []).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadHandoffError({
            reason: "not_found",
            message: "The thread was not found.",
            cause,
          }),
      ),
    );
    const handoff = thread.handoff;
    if (handoff?.state !== "departing") {
      recovering.delete(threadId);
      return handoff;
    }
    const { handoffId } = handoff;
    if (departing.has(handoffId)) return undefined;
    departing.add(handoffId);
    const fiber = yield* departOnce(thread, handoff).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          departing.delete(handoffId);
          if (departFibers.get(handoffId) === fiber) departFibers.delete(handoffId);
        }),
      ),
      Effect.forkIn(handoffs),
    );
    departFibers.set(handoffId, fiber);
    return yield* Fiber.join(fiber);
  });

  /** Background subagents outlive their turn and still change the checkout a move would pack. */
  const subagentsStillWork = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.map(
        (shell) => shell?.pendingBackgroundTasks?.some((task) => task.kind === "subagent") ?? false,
      ),
      Effect.orElseSucceed(() => false),
    );

  /** Work the thread shows as Waiting on: the agent resumes when it ends, as after a turn. */
  const backgroundWorkHolds = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.map((shell) => backgroundWorkHoldsCompletion(shell?.pendingBackgroundTasks ?? [])),
      Effect.orElseSucceed(() => false),
    );

  const optionsWithContext: ThreadHandoff["Service"]["optionsWithContext"] = Effect.fn(
    "ThreadHandoff.optionsWithContext",
  )(function* (threadId, authority) {
    const records = yield* threads.getThreadRecords(threadId, []).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadHandoffError({
            reason: "not_found",
            message: "The thread was not found.",
            cause,
          }),
      ),
    );
    const listed = yield* links.list.pipe(
      Effect.mapError(
        (cause) => new ThreadHandoffError({ reason: "failed", message: cause.message, cause }),
      ),
    );
    const classification = yield* classifyWorkspace(records.thread, { inspectScratch: true });
    const sourceRepo =
      classification.kind === "packable_git"
        ? (yield* sourceRepoOf(records.thread.projectId)).cloneable
        : undefined;
    const blockedReason =
      classification.kind === "reserved_app" ||
      classification.kind === "missing_folder" ||
      classification.kind === "git_error"
        ? classification.reason
        : null;
    const rows = yield* Effect.forEach(
      listed,
      (link) =>
        Effect.gen(function* () {
          const destination = { environmentId: link.environmentId, label: link.label };
          if (link.status !== "reachable" || link.access === "read-only") {
            return {
              ...destination,
              projectId: null,
              reason:
                link.status === "expired"
                  ? "The link expired."
                  : link.status !== "reachable"
                    ? "Not answering right now."
                    : "This link is read-only, so nothing can be moved over it.",
            };
          }
          if (
            classification.kind === "reserved_app" ||
            classification.kind === "missing_folder" ||
            classification.kind === "git_error"
          ) {
            return {
              ...destination,
              projectId: null,
              reason: classification.reason,
            };
          }
          return yield* Effect.gen(function* () {
            const resolved = yield* links.resolve(link.environmentId);
            const supportsMoveWithMessage = resolved.capabilities.threadMoveWithMessage === true;
            const supportsNoProject = resolved.capabilities.threadHandoffNoProject === true;
            const supportsAutoClone = resolved.capabilities.threadHandoffAutoClone === true;
            if (
              (classification.kind === "scratch" ||
                classification.kind === "non_git" ||
                classification.kind === "unborn_git") &&
              !supportsNoProject
            ) {
              return {
                ...destination,
                projectId: null,
                reason: updateForNoProject(link.label),
                ...(supportsMoveWithMessage ? { moveWithMessage: true } : {}),
              };
            }
            const match = yield* inspectRemoteProject(
              scopeFor(records.thread),
              link.environmentId,
              records.thread.projectId,
              {
                mode: classification.kind,
                supportsNoProject,
                supportsAutoClone,
                linkAccess: link.access,
                ...(authority?.canAutoClone === undefined
                  ? {}
                  : { canAutoClone: authority.canAutoClone }),
                label: link.label,
              },
            );
            return {
              ...destination,
              ...match,
              ...(supportsMoveWithMessage ? { moveWithMessage: true } : {}),
              ...(classification.kind === "scratch" && classification.scratchNotice !== undefined
                ? { scratchNotice: classification.scratchNotice }
                : {}),
            };
          }).pipe(
            Effect.catch((error) =>
              Effect.succeed({ ...destination, projectId: null, reason: error.message }),
            ),
          );
        }),
      { concurrency: 4 },
    );
    return {
      options: rows,
      transferKind: classification.kind,
      ...(blockedReason === null ? {} : { transferReason: blockedReason }),
      ...(classification.kind === "scratch" && classification.scratchNotice !== undefined
        ? { scratchNotice: classification.scratchNotice }
        : {}),
      ...(sourceRepo === undefined ? {} : { sourceRepo }),
    };
  });

  const options: ThreadHandoff["Service"]["options"] = (threadId, authority) =>
    optionsWithContext(threadId, authority).pipe(Effect.map((result) => result.options));

  const notFound = () =>
    new ThreadHandoffError({ reason: "not_found", message: "The thread was not found." });

  const requestCards = (threadId: ThreadId) =>
    threads
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["handoff_request"],
        messageRoles: [],
      })
      .pipe(
        Effect.map((records) =>
          records.turnItems.flatMap((item) =>
            item.type === "handoff_request" && item.runId !== null && item.nodeId !== null
              ? [{ ...item, runId: item.runId, nodeId: item.nodeId }]
              : [],
          ),
        ),
        Effect.mapError(notFound),
      );
  type RequestCard = Effect.Success<ReturnType<typeof requestCards>>[number];

  const recordRequest = (
    card: Pick<
      RequestCard,
      "id" | "threadId" | "runId" | "nodeId" | "environmentId" | "label" | "projectId"
    > & { readonly continuationPrompt?: string | undefined },
    handoffStatus: RequestCard["handoffStatus"],
  ) =>
    threads
      .dispatch({
        type: "handoff_request.record",
        commandId: CommandId.make(`handoff-request:${card.id}:${handoffStatus}`),
        threadId: card.threadId,
        runId: card.runId,
        nodeId: card.nodeId,
        turnItemId: card.id,
        ...(card.environmentId === undefined ? {} : { environmentId: card.environmentId }),
        ...(card.label === undefined ? {} : { label: card.label }),
        ...(card.projectId === undefined ? {} : { projectId: card.projectId }),
        ...(card.continuationPrompt === undefined
          ? {}
          : { continuationPrompt: card.continuationPrompt }),
        handoffStatus,
      })
      .pipe(
        Effect.asVoid,
        Effect.mapError(
          (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
        ),
      );

  /** Ends requests still open, which a newer request or a move by other means replaces. */
  const closeOpenRequests = (threadId: ThreadId) =>
    requestCards(threadId).pipe(
      Effect.flatMap((cards) =>
        Effect.forEach(
          cards.filter((card) => card.handoffStatus === "pending"),
          (card) => recordRequest(card, "cancelled"),
          { discard: true },
        ),
      ),
    );

  const propose: ThreadHandoff["Service"]["propose"] = Effect.fn("ThreadHandoff.propose")(
    function* (scope, input) {
      if (scope.thread === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Only an agent running in a T3 thread can ask to move it.",
        });
      }
      const threadId = scope.thread.threadId;
      const records = yield* threads
        .getThreadRecords(threadId, ["runs"], { messageRoles: [] })
        .pipe(Effect.mapError(notFound));
      const thread = records.thread;
      if (thread.projectId === MTALK_APP_PROJECT_ID) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Your mTalk App stays on this machine, so it cannot move.",
        });
      }
      if (input.projectId === MTALK_APP_PROJECT_ID) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Your mTalk App cannot receive moved threads.",
        });
      }
      if (thread.archivedAt !== null) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Unarchive the thread to move it.",
        });
      }
      // Moving on over a broader link would shed the limit this thread arrived with.
      if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
        return yield* new ThreadHandoffError({ reason: "refused", message: STILL_FENCED });
      }
      const current = thread.handoff?.state ?? null;
      if (current === "pending" || current === "departing" || current === "departed") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: `This thread's move is already ${current}.`,
        });
      }
      // The card belongs to the turn that asks, as a link or secret request does.
      const run = ThreadManagement.latestActiveRun(records);
      if (
        run === undefined ||
        run.rootNodeId === null ||
        run.providerInstanceId !== scope.thread.providerInstanceId
      ) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Asking to move a thread requires an active run of that thread's own agent.",
        });
      }
      const suggested =
        input.environmentId === undefined
          ? undefined
          : yield* links.get(input.environmentId).pipe(
              Effect.map(Option.getOrUndefined),
              Effect.orElseSucceed(() => undefined),
            );
      const suggestion =
        input.environmentId === undefined
          ? {}
          : {
              environmentId: input.environmentId,
              ...(suggested === undefined ? {} : { label: suggested.label }),
              ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
            };
      yield* closeOpenRequests(threadId);
      yield* recordRequest(
        {
          id: TurnItemId.make(
            `turn-item:handoff-request:${(yield* random.uuidV4()).replaceAll("-", "")}`,
          ),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          ...suggestion,
          continuationPrompt: input.continuationPrompt,
        },
        "pending",
      );
      return suggestion;
    },
  );

  const keepMessage = (threadId: ThreadId, sent: OrchestrationV2ThreadHandoffMessage) => {
    // Only the server marks a message as a guest's, when a guest sends it.
    const message = withoutGuestAttribution(sent);
    return AttachmentClaims.claimPendingAttachments({
      threadId,
      attachments: message.attachments,
    }).pipe(
      claimServices,
      Effect.map(({ attachments, claimedPaths }) => {
        const context = remapComposerContextAttachments(
          message.context,
          message.attachments,
          attachments,
        );
        return {
          kept: {
            ...message,
            attachments,
            ...(context === undefined ? {} : { context }),
          } satisfies OrchestrationV2ThreadHandoffMessage,
          claimedPaths,
        };
      }),
      Effect.mapError(
        (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
      ),
    );
  };

  const start: ThreadHandoff["Service"]["start"] = Effect.fn("ThreadHandoff.start")(
    function* (input, authority) {
      const records = yield* threads
        .getThreadRecords(input.threadId, ["runs"])
        .pipe(Effect.mapError(notFound));
      const thread = records.thread;
      if (thread.projectId === MTALK_APP_PROJECT_ID) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Your mTalk App stays on this machine, so it cannot move.",
        });
      }
      if (input.projectId === MTALK_APP_PROJECT_ID) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Your mTalk App cannot receive moved threads.",
        });
      }
      if (thread.archivedAt !== null) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Unarchive the thread to move it.",
        });
      }
      // Moving on over a broader link would shed the limit this thread arrived with.
      if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
        return yield* new ThreadHandoffError({ reason: "refused", message: STILL_FENCED });
      }
      const current = thread.handoff?.state ?? null;
      if (current === "pending" || current === "departing" || current === "departed") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: `This thread's move is already ${current}.`,
        });
      }
      // Replacing that move would delete the message no client has taken back yet.
      if (
        thread.handoff?.state === "failed" &&
        thread.handoff.message !== undefined &&
        input.message === undefined
      ) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message:
            "This thread has a message that was not sent. Open it on desktop or web to get it back, then move it.",
        });
      }
      if (input.message !== undefined) {
        if (input.turnItemId !== undefined) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "A move that answers an agent's request carries no message.",
          });
        }
        // Moving would part them from the thread they belong to.
        if (thread.lineage.relationshipToParent === "subagent" || thread.lineage.sideChat) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "Subagent threads and side chats stay with their parent thread.",
          });
        }
        if (input.message.text.trim() === "" && input.message.attachments.length === 0) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "Write a message to move the thread with.",
          });
        }
        // Signing a provider out takes a scope a move does not check; it is no message to carry.
        if (isProviderSignOutPrompt(input.message)) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "Send /logout on the machine whose provider it signs out.",
          });
        }
        // A file already stored is some thread's; the move deletes what it carried when it ends.
        if (
          input.message.attachments.some(
            (attachment) => !AttachmentClaims.attachmentIsPendingUpload(attachment),
          )
        ) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "A moved message accepts only pending attachment uploads.",
          });
        }
      }
      const request =
        input.turnItemId === undefined
          ? undefined
          : (yield* requestCards(input.threadId)).find((card) => card.id === input.turnItemId);
      if (input.turnItemId !== undefined && request?.handoffStatus !== "pending") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This request to move the thread was already answered.",
        });
      }
      const link = (yield* links.list.pipe(Effect.orElseSucceed(() => []))).find(
        (candidate) => candidate.environmentId === input.environmentId,
      );
      if (link === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "That environment is not linked.",
        });
      }
      // The project the agent named holds only for the machine it suggested.
      const projectHint =
        input.projectId ??
        (request?.environmentId === input.environmentId ? request.projectId : undefined);
      if (projectHint === MTALK_APP_PROJECT_ID) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Your mTalk App cannot receive moved threads.",
        });
      }
      if (input.message !== undefined) {
        yield* requireMoveWithMessage(input.environmentId, link.label);
      }
      const classification = yield* classifyWorkspace(thread);
      if (
        classification.kind === "reserved_app" ||
        classification.kind === "missing_folder" ||
        classification.kind === "git_error"
      ) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: classification.reason,
        });
      }
      let projectId: ProjectId | undefined;
      let targetScratch = false;
      let conversationOnly = false;
      let autoClone: OrchestrationV2ThreadHandoffAutoClone | undefined;
      if (classification.kind === "packable_git") {
        if (input.conversationOnly === true || input.scratch === true) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "This thread is in a Git repository and moves with its code.",
          });
        }
        if (input.autoClone === true && projectHint === undefined) {
          if (authority?.canAutoClone === false) {
            return yield* new ThreadHandoffError({
              reason: "refused",
              message:
                "Cloning a repository on another machine requires source-control write permission.",
            });
          }
          if (link.access !== "full-access") {
            return yield* new ThreadHandoffError({
              reason: "refused",
              message: `Auto-cloning on ${link.label} requires a full-access link.`,
            });
          }
          const resolved = yield* links
            .resolve(input.environmentId)
            .pipe(
              Effect.mapError(
                (error) => new ThreadHandoffError({ reason: "failed", message: error.message }),
              ),
            );
          if (resolved.capabilities.threadHandoffAutoClone !== true) {
            return yield* new ThreadHandoffError({
              reason: "refused",
              message: `Update mTalk on ${link.label} to auto-clone repositories during handoff.`,
            });
          }
          const inspected = yield* inspectRemoteProject(
            scopeFor(thread),
            input.environmentId,
            thread.projectId,
            {
              mode: "packable_git",
              supportsNoProject: false,
              supportsAutoClone: true,
              linkAccess: link.access,
              canAutoClone: true,
              label: link.label,
            },
          );
          if (inspected.projectId !== null) {
            projectId = inspected.projectId;
          } else if ("autoClone" in inspected && inspected.autoClone !== undefined) {
            autoClone = {
              repository: inspected.autoClone.repository,
              remoteUrl: inspected.autoClone.remoteUrl,
              destinationPath: inspected.autoClone.destinationPath,
              displayPath: inspected.autoClone.displayPath,
              title: inspected.autoClone.title,
              ...(inspected.autoClone.restoredArchived === true
                ? { restoredArchived: true as const }
                : {}),
            };
          } else {
            return yield* new ThreadHandoffError({
              reason: "project_required",
              message: inspected.reason ?? "Choose the destination project for this thread.",
            });
          }
        } else {
          // Resolved once and kept, so a restart mid-move lands in the same project.
          projectId = yield* remoteProject(
            scopeFor(thread),
            input.environmentId,
            thread.projectId,
            projectHint,
            { mode: "packable_git", supportsNoProject: false },
          );
        }
      } else if (classification.kind === "scratch") {
        yield* requireNoProjectHandoff(input.environmentId, link.label);
        targetScratch = true;
        const match = yield* inspectRemoteProject(
          scopeFor(thread),
          input.environmentId,
          thread.projectId,
          { mode: "scratch", supportsNoProject: true },
        );
        projectId = match.projectId ?? undefined;
      } else {
        if (input.conversationOnly !== true) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message:
              "This thread's folder is not a Git repository with a commit. Update mTalk on this device or confirm moving only the conversation.",
          });
        }
        yield* requireNoProjectHandoff(input.environmentId, link.label);
        conversationOnly = true;
        if (input.scratch === true) {
          targetScratch = true;
          const match = yield* inspectRemoteProject(
            scopeFor(thread),
            input.environmentId,
            thread.projectId,
            { mode: "scratch", supportsNoProject: true },
          );
          projectId = match.projectId ?? undefined;
        } else {
          const inspected = yield* inspectRemoteProject(
            scopeFor(thread),
            input.environmentId,
            thread.projectId,
            { mode: classification.kind, supportsNoProject: true },
          );
          if (projectHint !== undefined) {
            const choices = "projectChoices" in inspected ? inspected.projectChoices : undefined;
            const matchedChoice = choices?.find((choice) => choice.id === projectHint);
            if (matchedChoice === undefined && inspected.projectId !== projectHint) {
              return yield* new ThreadHandoffError({
                reason: "project_required",
                message: "Choose an active destination project on that machine.",
              });
            }
            if (matchedChoice?.isScratch === true) {
              targetScratch = true;
            }
            projectId = projectHint;
          } else if (inspected.projectId !== null) {
            projectId = inspected.projectId;
          } else {
            return yield* new ThreadHandoffError({
              reason: "project_required",
              message: inspected.reason ?? "Choose the destination project for this thread.",
            });
          }
        }
      }
      const handoffId = (yield* random.uuidV4()).replaceAll("-", "");
      const busy = records.runs.some(
        (run) =>
          run.status === "running" ||
          run.status === "starting" ||
          run.status === "waiting" ||
          run.status === "queued" ||
          run.status === "preparing",
      );
      // Until the move is recorded, nothing else knows these copies; a refusal deletes them.
      let claimed: Effect.Success<ReturnType<typeof keepMessage>> | undefined;
      let recorded = false;
      const record = (...args: Parameters<typeof setHandoff>) =>
        setHandoff(...args).pipe(Effect.tap(() => Effect.sync(() => (recorded = true))));
      // Once the move starts, the server owns it even if the client stops waiting.
      return yield* Effect.gen(function* () {
        // Its attachments belong to the thread from now on, so they outlast the upload sweep.
        claimed =
          input.message === undefined
            ? undefined
            : yield* keepMessage(input.threadId, input.message);
        const message = claimed?.kept;
        const base = {
          handoffId,
          environmentId: input.environmentId,
          label: link.label,
          ...(projectId === undefined ? {} : { projectId }),
          ...(targetScratch ? { scratch: true as const } : {}),
          ...(conversationOnly ? { conversationOnly: true as const } : {}),
          ...(autoClone === undefined ? {} : { autoClone }),
          ...(request?.continuationPrompt === undefined
            ? {}
            : { continuationPrompt: request.continuationPrompt }),
          ...(message === undefined ? {} : { message }),
        };
        if (message !== undefined && (busy || (yield* backgroundWorkHolds(input.threadId)))) {
          const pending: OrchestrationV2ThreadHandoff = { state: "pending", ...base };
          yield* record(input.threadId, thread.handoff ?? null, pending, "pending");
          // The turn may have ended while the other machine was asked about its projects.
          yield* settle(input.threadId);
          const settled = yield* threads
            .getThreadRecords(input.threadId, [])
            .pipe(Effect.mapError(notFound));
          return settled.thread.handoff ?? pending;
        }
        if (busy) {
          // The agent that asked is still in its turn; anything else the user stops first.
          if (request === undefined) {
            return yield* new ThreadHandoffError({
              reason: "refused",
              message: "The thread is running a turn. Stop it, then move it.",
            });
          }
          const pending: OrchestrationV2ThreadHandoff = {
            state: "pending",
            ...base,
            acceptedAt: DateTime.formatIso(yield* DateTime.now),
          };
          yield* record(input.threadId, thread.handoff ?? null, pending, "pending", request.id);
          // The turn may have ended while the other machine was asked about its projects.
          yield* settle(input.threadId);
          const settled = yield* threads
            .getThreadRecords(input.threadId, [])
            .pipe(Effect.mapError(notFound));
          if (settled.thread.handoff === undefined) {
            return yield* new ThreadHandoffError({
              reason: "refused",
              message: "A message sent in the meantime keeps this thread here.",
            });
          }
          return settled.thread.handoff;
        }
        if (yield* subagentsStillWork(input.threadId)) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: SUBAGENTS_STILL_WORK,
          });
        }
        const moving: OrchestrationV2ThreadHandoff = {
          state: "departing",
          ...base,
          ...(autoClone !== undefined && projectId === undefined
            ? { phase: "cloning" as const }
            : {}),
        };
        yield* record(input.threadId, thread.handoff ?? null, moving, "departing", request?.id);
        if (request === undefined) {
          yield* closeOpenRequests(input.threadId).pipe(Effect.ignoreCause({ log: true }));
        }
        if (autoClone !== undefined && projectId === undefined) {
          // Do not block the client RPC on a multi-minute clone; clients follow state transitions.
          yield* depart(input.threadId).pipe(
            Effect.ignoreCause({ log: true }),
            Effect.forkIn(handoffs),
          );
          return moving;
        }
        return (yield* depart(input.threadId)) ?? moving;
      }).pipe(
        Effect.onError(() =>
          recorded || claimed === undefined
            ? Effect.void
            : AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths).pipe(claimServices),
        ),
        Effect.forkIn(handoffs),
        Effect.flatMap(Fiber.join),
      );
    },
  );

  const cancel: ThreadHandoff["Service"]["cancel"] = Effect.fn("ThreadHandoff.cancel")(
    function* (input) {
      if (input.turnItemId !== undefined) {
        const request = (yield* requestCards(input.threadId)).find(
          (card) => card.id === input.turnItemId,
        );
        if (request?.handoffStatus !== "pending") {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "This request to move the thread was already answered.",
          });
        }
        return yield* recordRequest(request, "declined");
      }
      const { thread } = yield* threads
        .getThreadRecords(input.threadId, [])
        .pipe(Effect.mapError(notFound));
      const handoff = thread.handoff;
      if (input.messageId !== undefined) {
        // Taking a failed move's message back never ends the move that replaced it.
        if (handoff?.state !== "failed" || handoff.handoffId !== input.handoffId) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "This thread's move changed.",
          });
        }
        // Taken back already, by this caller or another.
        if (handoff.message === undefined) return;
        if (handoff.message.messageId !== input.messageId) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "That message is not the one this move carried.",
          });
        }
        const { message: _message, projectId: _projectId, ...kept } = handoff;
        return yield* setHandoff(
          input.threadId,
          handoff,
          { ...kept, messageReturned: true },
          "message-returned",
        );
      }
      if (handoff?.state === "failed" && input.handoffId === handoff.handoffId) {
        // Dismissing the notice must not drop a message nobody has taken back yet.
        if (handoff.message !== undefined) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "This move still holds a message that was not sent.",
          });
        }
        return yield* setHandoff(input.threadId, handoff, null, "dismiss");
      }
      if (handoff?.state !== "pending" && handoff?.state !== "departing") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This thread has no move to cancel.",
        });
      }
      if (handoff.state === "departing" && handoff.confirmingImport === true) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message:
            "The thread is already arriving on the other machine and can no longer be cancelled.",
        });
      }
      // A device acting on the move it shows must not end a newer one.
      // When mobile cancels a cloning move that carries a message, preserve the message in
      // `failed` state (atomically fenced against `confirmingImport`) so attachments stay intact
      // and the user can immediately tap Retry move.
      const nextHandoff: OrchestrationV2ThreadHandoff | null =
        handoff.state === "departing" && input.keepMessage === true && handoff.message !== undefined
          ? failedWith(handoff, "Move cancelled.")
          : null;
      yield* setHandoff(
        input.threadId,
        { state: handoff.state, handoffId: input.handoffId ?? handoff.handoffId },
        nextHandoff,
        "cancel",
        undefined,
        handoff.state === "departing",
      );
      if (handoff.state === "departing") {
        // Interrupt only this move's local fiber; leave any shared clone on target untouched.
        const fiber = departFibers.get(handoff.handoffId);
        if (fiber !== undefined) {
          yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
        }
      }
    },
  );

  const retry: ThreadHandoff["Service"]["retry"] = Effect.fn("ThreadHandoff.retry")(
    function* (input, authority) {
      const records = yield* threads
        .getThreadRecords(input.threadId, ["runs"])
        .pipe(Effect.mapError(notFound));
      const thread = records.thread;
      const failed = thread.handoff;
      if (failed?.state !== "failed" || failed.handoffId !== input.handoffId) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This thread's failed move changed and cannot be retried.",
        });
      }
      if (thread.archivedAt !== null) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Unarchive the thread to move it.",
        });
      }
      if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
        return yield* new ThreadHandoffError({ reason: "refused", message: STILL_FENCED });
      }
      if (
        failed.autoClone !== undefined &&
        failed.projectId === undefined &&
        authority?.canAutoClone === false
      ) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message:
            "Cloning a repository on another machine requires source-control write permission.",
        });
      }
      const link = (yield* links.list.pipe(Effect.orElseSucceed(() => []))).find(
        (candidate) => candidate.environmentId === failed.environmentId,
      );
      if (link === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "That environment is not linked.",
        });
      }
      if (failed.message !== undefined) {
        yield* requireMoveWithMessage(failed.environmentId, link.label);
      }
      const nextHandoffId = (yield* random.uuidV4()).replaceAll("-", "");
      const base = {
        handoffId: nextHandoffId,
        environmentId: failed.environmentId,
        label: link.label,
        ...(failed.projectId === undefined ? {} : { projectId: failed.projectId }),
        ...(failed.scratch === true ? { scratch: true as const } : {}),
        ...(failed.conversationOnly === true ? { conversationOnly: true as const } : {}),
        ...(failed.autoClone === undefined ? {} : { autoClone: failed.autoClone }),
        ...(failed.message === undefined ? {} : { message: failed.message }),
      };
      const busy = records.runs.some(
        (run) =>
          run.status === "running" ||
          run.status === "starting" ||
          run.status === "waiting" ||
          run.status === "queued" ||
          run.status === "preparing",
      );
      if (failed.message !== undefined && (busy || (yield* backgroundWorkHolds(input.threadId)))) {
        const pending: OrchestrationV2ThreadHandoff = { state: "pending", ...base };
        yield* setHandoff(input.threadId, failed, pending, "retry-pending");
        yield* settle(input.threadId);
        const settled = yield* threads
          .getThreadRecords(input.threadId, [])
          .pipe(Effect.mapError(notFound));
        return settled.thread.handoff ?? pending;
      }
      if (busy) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "The thread is running a turn. Stop it, then retry the move.",
        });
      }
      if (yield* subagentsStillWork(input.threadId)) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: SUBAGENTS_STILL_WORK,
        });
      }
      const moving: OrchestrationV2ThreadHandoff = {
        state: "departing",
        ...base,
        ...(failed.autoClone !== undefined && failed.projectId === undefined
          ? { phase: "cloning" as const }
          : {}),
      };
      yield* setHandoff(input.threadId, failed, moving, "retry-departing");
      if (failed.autoClone !== undefined && failed.projectId === undefined) {
        yield* depart(input.threadId).pipe(
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(handoffs),
        );
        return moving;
      }
      return (yield* depart(input.threadId)) ?? moving;
    },
  );

  const adopt: ThreadHandoff["Service"]["adopt"] = Effect.fn("ThreadHandoff.adopt")(
    function* (threadId) {
      const { thread } = yield* threads
        .getThreadRecords(threadId, [])
        .pipe(Effect.mapError(notFound));
      if (!isMovedThreadId(thread.id) || thread.linkOrigin === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This thread was not moved here from a linked environment.",
        });
      }
      yield* threads
        .dispatch({
          type: "thread.link-origin.adopt",
          commandId: CommandId.make(`command:handoff:${threadId}:adopt`),
          threadId,
        })
        .pipe(
          Effect.asVoid,
          Effect.mapError(
            (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
          ),
        );
    },
  );

  /** A pending move whose turn ended departs; one a restart cut short is settled. */
  const settle = Effect.fn("ThreadHandoff.settle")(
    function* (threadId: ThreadId) {
      // Every ended turn settles its thread; read history only when a move is pending.
      const shell = yield* threads.getThreadRecords(threadId, []);
      if (shell.thread.handoff === undefined) return;
      if (shell.thread.handoff.state === "pending") {
        const records = yield* threads.getThreadRecords(threadId, ["runs", "messages"], {
          messageRoles: ["user"],
        });
        const handoff = records.thread.handoff;
        if (handoff?.state !== "pending") return;
        const live = records.runs.some(
          (run) =>
            run.status === "running" ||
            run.status === "starting" ||
            run.status === "waiting" ||
            run.status === "preparing",
        );
        if (live) return;
        if (handoff.message !== undefined) {
          // A move with a message goes last: after what is queued and the work the thread
          // waits on, and not while Stop holds it.
          if (handoff.held === true || records.runs.some((run) => run.status === "queued")) return;
          if (yield* backgroundWorkHolds(threadId)) return;
        } else {
          // Someone wrote after the user accepted, steered into the turn or queued
          // after it: new instructions win. That is the user, or an agent the
          // user works through, such as an orchestrator.
          const asked =
            (handoff.acceptedAt === undefined
              ? undefined
              : Option.getOrUndefined(DateTime.make(handoff.acceptedAt))) ??
            records.runs.at(-1)?.requestedAt;
          const writtenSince = records.messages.some(
            (message) => asked !== undefined && DateTime.isGreaterThan(message.createdAt, asked),
          );
          if (writtenSince || records.runs.some((run) => run.status === "queued")) {
            yield* setHandoff(threadId, handoff, null, "cancel-by-user");
            return;
          }
        }
        if (yield* subagentsStillWork(threadId)) {
          yield* failMove(threadId, handoff, failedWith(handoff, SUBAGENTS_STILL_WORK));
          return;
        }
        const { acceptedAt: _accepted, held: _held, ...moving } = handoff;
        yield* setHandoff(
          threadId,
          handoff,
          {
            ...moving,
            state: "departing",
            ...(moving.autoClone !== undefined && moving.projectId === undefined
              ? { phase: "cloning" as const }
              : {}),
          },
          "departing",
        );
      }
      const now = yield* threads.getThreadRecords(threadId, []);
      if (now.thread.handoff?.state === "departing") {
        if (
          now.thread.handoff.autoClone !== undefined &&
          now.thread.handoff.projectId === undefined
        ) {
          yield* depart(threadId).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(handoffs));
        } else {
          yield* depart(threadId).pipe(Effect.ignoreCause({ log: true }));
        }
      }
    },
    Effect.ignoreCause({ log: true }),
  );

  /** Background work a move with a message waits on can end without a turn of its own. */
  const workCanEnd = (event: OrchestrationV2DomainEvent) =>
    (event.type === "provider-thread.updated" &&
      !backgroundWorkHoldsCompletion(event.payload.pendingBackgroundTasks ?? [])) ||
    (event.type === "subagent.updated" && !isOrchestrationV2WorkActive(event.payload.status)) ||
    (event.type === "turn-item.updated" && turnItemUpdateCanEndBackgroundWork(event.payload)) ||
    event.type === "run.background-work-cancelled";

  /** Only a thread whose move waits with a message is worth settling when such work ends. */
  const waitsWithMessage = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.map(
        (shell) => shell?.handoff?.state === "pending" && shell.handoff.message !== undefined,
      ),
      Effect.orElseSucceed(() => false),
    );

  const start_: ThreadHandoff["Service"]["start_"] = () =>
    forkParked(
      Effect.gen(function* () {
        const snapshot = yield* projections.getPendingHandoffSnapshot().pipe(Effect.option);
        // Moves a restart cut short, or that were waiting for a turn that ended meanwhile.
        yield* Effect.forEach(
          Option.getOrUndefined(snapshot)?.threadIds ?? [],
          (threadId) => settle(threadId).pipe(Effect.forkIn(handoffs)),
          { discard: true },
        );
        // Turns that ended from the snapshot on, during that sweep included, still settle.
        const ended = Option.match(snapshot, {
          onNone: () => threads.streamDomainEvents,
          onSome: ({ snapshotSequence }) => threads.streamDomainEventsFrom(snapshotSequence),
        });
        yield* ended.pipe(
          Stream.filterEffect((event) =>
            workCanEnd(event)
              ? waitsWithMessage(event.threadId)
              : Effect.succeed(
                  (event.type === "run.updated" &&
                    ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(
                      event.payload.status,
                    )) ||
                    // A move with a message that Resume released, or that a run ended under.
                    (event.type === "thread.metadata-updated" &&
                      event.payload.handoff?.state === "pending" &&
                      event.payload.handoff.message !== undefined &&
                      event.payload.handoff.held !== true),
                ),
          ),
          Stream.map((event) => event.threadId),
          Stream.merge(
            Stream.tick("30 seconds").pipe(
              Stream.flatMap(() => Stream.fromIterable([...recovering.keys()])),
            ),
          ),
          // Each thread settles on its own fiber: one stalled move must not hold up the others.
          Stream.runForEach((threadId) => settle(threadId).pipe(Effect.forkIn(handoffs))),
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  return ThreadHandoff.of({
    options,
    optionsWithContext,
    propose,
    start,
    retry,
    cancel,
    adopt,
    start_,
    settle,
  });
});

export const layer = Layer.effect(ThreadHandoff, make);
