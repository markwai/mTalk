// oxlint-disable-next-line effecttsgo/node-builtin-import -- Stable command identities never include message contents.
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  isRuntimeModeAbove,
  MessageId,
  ThreadId,
  WorkstreamError,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadShell,
  type RuntimeMode,
  type WorkstreamSend,
  type WorkstreamSendReceipt,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { draftModelPickMatchesThread } from "@t3tools/shared/model";
import { workstreamLeadName } from "@t3tools/shared/mtalk/workstreamChat";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Organizer from "./WorkstreamOrganizer.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as Intake from "../../orchestration-v2/ThreadMessageIntake.ts";
import { DispatchModeLimit } from "../../orchestration-v2/DispatchModeLimit.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as Git from "../../vcs/GitVcsDriver.ts";
import * as SourceControl from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { WorkstreamDispatchGuard } from "./dispatchGuard.ts";
import { workstreamTargetRefusal } from "./delivery.ts";
import { LEAD_TURN_HINT } from "./chatRules.ts";

const isWorkstreamError = Schema.is(WorkstreamError);

const limitDispatchTo = (runtimeMode: RuntimeMode) =>
  Effect.updateService(DispatchModeLimit, (limit) =>
    limit && !isRuntimeModeAbove(limit.runtimeMode, runtimeMode)
      ? limit
      : { interactionMode: "default" as const, ...limit, runtimeMode },
  );

type SendServices =
  | Effect.Services<ReturnType<typeof Intake.launchThread>>
  | Effect.Services<ReturnType<typeof Intake.dispatchCommand>>
  | ProjectStore.ProjectStoreV2
  | ServerEnvironment.ServerEnvironment
  | ServerSettings.ServerSettingsService;
export class WorkstreamChat extends Context.Service<
  WorkstreamChat,
  {
    readonly send: (
      input: WorkstreamSend,
    ) => Effect.Effect<WorkstreamSendReceipt, WorkstreamError, SendServices>;
  }
>()("t3/mtalk/workstreams/WorkstreamChat") {}

export const make = Effect.gen(function* () {
  const organizer = yield* Organizer.WorkstreamOrganizer;
  const send = Effect.fn("Workstreams.send")(
    function* (input: WorkstreamSend) {
      const prior = yield* organizer.receipt(input.sendId);
      if (prior) return prior;
      const snapshot = yield* organizer.chatRead(input.name);
      if (!snapshot) return yield* new WorkstreamError({ stage: "snapshot-missing" });
      const threads = yield* ThreadManagement.ThreadManagementService;
      const environment = yield* (yield* ServerEnvironment.ServerEnvironment).getDescriptor;
      const hash = NodeCrypto.createHash("sha256").update(input.sendId).digest("hex").slice(0, 32);
      const id = `ws:send:${hash}`;
      const commandId = CommandId.make(id);
      const messageId = MessageId.make(id);
      const messageReceipt = Effect.fn("Workstreams.messageReceipt")(function* (
        threadId: ThreadId,
      ) {
        const receipt = Option.getOrUndefined(yield* threads.getCommandReceipt(commandId));
        if (
          receipt &&
          (receipt.threadId !== threadId || receipt.commandType !== "message.dispatch")
        )
          return yield* new WorkstreamError({ stage: "receipt-conflict" });
        return receipt;
      });
      const base = {
        sendId: input.sendId,
        messageId,
        name: input.name,
        text: input.message.text.slice(0, 1000),
        attachmentCount: input.message.attachments.length,
        auto: input.target.type === "auto",
        createdAt: DateTime.formatIso(yield* DateTime.now),
      };
      const destination = input.target;
      if (
        destination.type === "thread" &&
        (destination.environmentId
          ? destination.environmentId !== environment.environmentId
          : snapshot.members.filter((m) => m.threadId === destination.threadId).length > 1)
      ) {
        const refused: WorkstreamSendReceipt = {
          ...base,
          status: "refused",
          why: "The destination machine changed. Choose a destination again.",
        };
        yield* organizer.saveReceipt(refused);
        return refused;
      }
      const savedDecision = yield* organizer.sendDecision(input.sendId);
      const route =
        savedDecision ??
        (input.target.type === "auto"
          ? yield* organizer
              .route(snapshot, input.message.text, environment.environmentId)
              .pipe(Effect.orElseSucceed(() => null))
          : {
              target:
                input.target.type === "thread"
                  ? input.target.threadId
                  : input.target.type === "lead"
                    ? "answer"
                    : "new",
              why: "You chose it",
            });
      if (!route) {
        const refused: WorkstreamSendReceipt = {
          ...base,
          status: "refused",
          why: "Auto could not choose a destination. Pick a thread, ask the lead, or try again.",
        };
        yield* organizer.saveReceipt(refused);
        return refused;
      }
      if (!savedDecision) yield* organizer.saveSendDecision(input.sendId, route);
      const renamedReceipt = Effect.gen(function* () {
        if (yield* organizer.chatRead(input.name)) return null;
        const receipt: WorkstreamSendReceipt = {
          ...base,
          status: "refused",
          why: "This workstream was renamed. Send again.",
        };
        yield* organizer.saveReceipt(receipt);
        return receipt;
      });
      let why = route.why;
      const prepared =
        input.target.type !== "thread" && (route.target === "new" || route.target === "answer")
          ? yield* Effect.suspend(() =>
              Effect.gen(function* () {
                const memberProjects = snapshot.members.filter(
                  (m) => m.environmentId === environment.environmentId && m.projectId,
                );
                const common = memberProjects.toSorted(
                  (a, b) =>
                    memberProjects.filter((m) => m.projectId === b.projectId).length -
                    memberProjects.filter((m) => m.projectId === a.projectId).length,
                )[0]?.projectId;
                const projectId =
                  (route.target === "answer"
                    ? input.scratchProjectId
                    : (input.projectId ?? common)) ??
                  input.scratchProjectId ??
                  input.projectId;
                if (!projectId) return yield* new WorkstreamError({ stage: "project-missing" });
                const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
                const defaults = resolveProjectSettings(settings, projectId).settings;
                const runtimeMode = input.runtimeMode ?? defaults.defaultRuntimeMode;
                const modelSelection = input.modelSelection ?? defaults.defaultModelSelection;
                if (!modelSelection) return yield* new WorkstreamError({ stage: "model-missing" });
                const workspaceStrategy =
                  route.target === "new"
                    ? yield* Effect.suspend(() =>
                        Effect.gen(function* () {
                          const projects = yield* ProjectStore.ProjectStoreV2;
                          const project = yield* projects.get(projectId);
                          if (Option.isNone(project))
                            return yield* new WorkstreamError({ stage: "project-missing" });
                          const cwd = project.value.workspaceRoot;
                          const scratch = projectId === input.scratchProjectId;
                          const gitOption = yield* Effect.serviceOption(Git.GitVcsDriver);
                          const sourceOption = yield* Effect.serviceOption(
                            SourceControl.SourceControlProviderRegistry,
                          );
                          if (!scratch && (Option.isNone(gitOption) || Option.isNone(sourceOption)))
                            return yield* new WorkstreamError({ stage: "git-unavailable" });
                          return yield* Effect.suspend(() =>
                            Effect.gen(function* () {
                              if (scratch) {
                                why += "; this uses the scratch project";
                                return { type: "root" as const };
                              }
                              if (Option.isNone(gitOption) || Option.isNone(sourceOption))
                                return yield* new WorkstreamError({ stage: "git-unavailable" });
                              const git = gitOption.value;
                              const origin = yield* git
                                .execute({
                                  operation: "Workstreams.defaultBranch",
                                  cwd,
                                  args: ["remote", "get-url", "origin"],
                                  allowNonZeroExit: true,
                                  timeoutMs: 5000,
                                })
                                .pipe(Effect.orElseSucceed(() => null));
                              const hasOrigin = origin?.exitCode === 0;
                              const remoteBranch = hasOrigin
                                ? yield* git
                                    .resolveDefaultBranchName(cwd, "origin")
                                    .pipe(Effect.orElseSucceed(() => null))
                                : null;
                              const provider =
                                !remoteBranch && hasOrigin
                                  ? yield* sourceOption.value
                                      .resolve({ cwd })
                                      .pipe(Effect.orElseSucceed(() => null))
                                  : null;
                              let branch =
                                remoteBranch ??
                                (provider
                                  ? yield* provider
                                      .getDefaultBranch({ cwd })
                                      .pipe(Effect.orElseSucceed(() => null))
                                  : null);
                              if (hasOrigin && !branch) {
                                for (const candidate of ["main", "master"]) {
                                  const exists = yield* git
                                    .execute({
                                      operation: "Workstreams.defaultBranch",
                                      cwd,
                                      args: [
                                        "show-ref",
                                        "--verify",
                                        "--quiet",
                                        `refs/remotes/origin/${candidate}`,
                                      ],
                                      allowNonZeroExit: true,
                                      timeoutMs: 5000,
                                    })
                                    .pipe(Effect.orElseSucceed(() => null));
                                  if (exists?.exitCode === 0) {
                                    branch = candidate;
                                    break;
                                  }
                                }
                              }
                              if (!hasOrigin) {
                                const configured = yield* git
                                  .execute({
                                    operation: "Workstreams.defaultBranch",
                                    cwd,
                                    args: ["config", "--get", "init.defaultBranch"],
                                    allowNonZeroExit: true,
                                    timeoutMs: 5000,
                                  })
                                  .pipe(Effect.orElseSucceed(() => null));
                                const branches = yield* git
                                  .listLocalBranchNames(cwd)
                                  .pipe(Effect.orElseSucceed((): readonly string[] => []));
                                for (const candidate of [
                                  configured?.stdout.trim(),
                                  "main",
                                  "master",
                                ]) {
                                  if (candidate && branches.includes(candidate)) {
                                    branch = candidate;
                                    break;
                                  }
                                }
                              }
                              const workspaceStrategy = branch
                                ? {
                                    type: "worktree" as const,
                                    baseRef: hasOrigin
                                      ? `origin/${branch.replace(/^origin\//, "")}`
                                      : branch,
                                    startFromOrigin: hasOrigin,
                                  }
                                : { type: "root" as const };
                              if (!branch)
                                why += "; no default branch, so this uses the project folder";
                              return workspaceStrategy;
                            }),
                          );
                        }),
                      )
                    : { type: "root" as const };
                return { projectId, modelSelection, workspaceStrategy, runtimeMode };
              }),
            )
          : null;
      return yield* organizer.withNameLock(
        input.name,
        Effect.gen(function* () {
          const renamed = yield* renamedReceipt;
          if (renamed) return renamed;
          let targetId: ThreadId;
          let status: WorkstreamSendReceipt["status"];
          const queueOnly = input.followUpBehavior === "queue";
          const dispatchModeFor = (queue: boolean) =>
            queue
              ? {
                  dispatchMode: { type: "queue_after_active" as const },
                  explicitQueue: true as const,
                }
              : {
                  dispatchMode: { type: "start_immediately" as const },
                  deliveryIntent: "auto" as const,
                };
          if (prepared) {
            const { projectId, modelSelection, workspaceStrategy, runtimeMode } = prepared;
            targetId = ThreadId.make(`${id}:${route.target}`);
            if (route.target === "answer") {
              const claimed = yield* organizer.lead(input.name);
              const shell = claimed
                ? yield* threads.getThreadShell(claimed).pipe(Effect.orElseSucceed(() => null))
                : null;
              const existingLead = shell && !shell.archivedAt && !shell.deletedAt ? shell : null;
              if (existingLead) targetId = existingLead.id;
              else {
                yield* threads.dispatch({
                  type: "thread.create",
                  commandId: CommandId.make(`${id}:lead-create`),
                  threadId: targetId,
                  projectId,
                  title: input.name,
                  tags: [`ws-lead:${input.name}`],
                  titleRenamed: true,
                  modelSelection,
                  runtimeMode,
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                  createdBy: "user",
                  creationSource: "web",
                });
                const replayed = yield* threads.getThreadShell(targetId);
                if (replayed?.archivedAt)
                  yield* threads.dispatch({
                    type: "thread.unarchive",
                    commandId: CommandId.make(`${id}:lead-unarchive`),
                    threadId: targetId,
                  });
                const requested = targetId;
                targetId = yield* (
                  claimed
                    ? organizer.replaceLead(input.name, claimed, requested)
                    : organizer.claimLead(input.name, requested)
                ).pipe(
                  Effect.onError(() =>
                    threads
                      .dispatch({
                        type: "thread.archive",
                        commandId: CommandId.make(`${id}:orphan`),
                        threadId: requested,
                      })
                      .pipe(Effect.ignore),
                  ),
                );
                if (targetId !== requested)
                  yield* threads.dispatch({
                    type: "thread.archive",
                    commandId: CommandId.make(`${id}:unused`),
                    threadId: requested,
                  });
              }
              yield* threads.dispatch({
                type: "thread.tag.set",
                commandId: CommandId.make(`${id}:lead-tag`),
                threadId: targetId,
                tag: `ws-lead:${input.name}`,
                tagged: true,
              });
              const lead = existingLead ?? (yield* threads.getThreadShell(targetId));
              const previousMode = lead?.runtimeMode ?? runtimeMode;
              const leadMode =
                input.runtimeMode && isRuntimeModeAbove(previousMode, input.runtimeMode)
                  ? input.runtimeMode
                  : previousMode;
              const tightening = leadMode !== previousMode;
              const guard = (id: CommandId, expected: typeof leadMode) =>
                Effect.provideService(WorkstreamDispatchGuard, {
                  commandId: id,
                  check: (current: OrchestrationV2ThreadShell | null) => {
                    if (
                      !current ||
                      current.deletedAt ||
                      current.archivedAt ||
                      workstreamLeadName(current.tags ?? []) !== input.name
                    )
                      return "The workstream lead changed. Send again.";
                    if (current.runtimeMode !== expected)
                      return "The lead's permissions changed. Check them and send again.";
                    return undefined;
                  },
                });
              const delivered = yield* Effect.gen(function* () {
                if (tightening && !(yield* threads.hasReceipt(commandId))) {
                  const modeId = CommandId.make(`${id}:mode`);
                  yield* threads
                    .dispatch({
                      type: "thread.runtime-mode.set",
                      commandId: modeId,
                      threadId: targetId,
                      runtimeMode: leadMode,
                    })
                    .pipe(guard(modeId, previousMode));
                }
                // A mode change can detach a session. Never steer a surviving turn with broader permissions.
                const leadQueueOnly =
                  queueOnly ||
                  tightening ||
                  (lead !== null &&
                    !draftModelPickMatchesThread(modelSelection, lead.modelSelection));
                yield* Intake.dispatchCommand(
                  {
                    type: "message.dispatch",
                    commandId,
                    messageId,
                    threadId: targetId,
                    ...input.message,
                    text: `${input.message.text}\n\n${LEAD_TURN_HINT}`,
                    modelSelection,
                    ...dispatchModeFor(leadQueueOnly),
                    createdBy: "user",
                    creationSource: "web",
                  },
                  { managesProviders: false },
                ).pipe(guard(commandId, leadMode), limitDispatchTo(leadMode));
              }).pipe(Effect.result);
              if (delivered._tag === "Failure") {
                const error = delivered.failure;
                if (
                  (error._tag === "OrchestratorCommandRejectedError" ||
                    (error._tag === "OrchestratorDispatchError" &&
                      error.commandType === "thread.runtime-mode.set")) &&
                  typeof error.cause === "string"
                )
                  why = error.cause;
                else if (error._tag === "OrchestratorThreadAboveModeLimitError")
                  why =
                    "The lead is running with broader permissions. Queue your message or wait for the turn to finish.";
                else return yield* error;
                status = "refused";
              } else {
                status = "answered";
                why = "Sent to the workstream lead";
              }
            } else {
              yield* Intake.launchThread({
                commandId: CommandId.make(`${id}:launch`),
                threadId: targetId,
                projectId,
                title: input.message.text.trim().split("\n")[0]!.slice(0, 100) || "Workstream task",
                generateTitle: true,
                modelSelection,
                runtimeMode,
                interactionMode: "default",
                workspaceStrategy,
                initialMessage: { ...input.message, messageId },
                createdBy: "user",
                creationSource: "web",
              });
              yield* threads.dispatch({
                type: "thread.tag.set",
                commandId: CommandId.make(`${id}:tag`),
                threadId: targetId,
                tag: `ws:${input.name}`,
                tagged: true,
              });
              status = "started";
            }
          } else {
            targetId = ThreadId.make(route.target);
            const matches = snapshot.members.filter((m) => m.threadId === targetId);
            const member =
              matches.find((m) => m.environmentId === environment.environmentId) ?? matches[0];
            if (member && member.environmentId !== environment.environmentId) {
              const receipt: WorkstreamSendReceipt = {
                ...base,
                status: "refused",
                environmentId: member.environmentId,
                threadId: member.threadId,
                title: member.title,
                why: `That thread is on ${member.machine}; open it beside the chat to message it there`,
              };
              yield* organizer.saveReceipt(receipt);
              return receipt;
            }
            const now = DateTime.toEpochMillis(yield* DateTime.now);
            const check = (shell: Parameters<typeof workstreamTargetRefusal>[0]) =>
              workstreamTargetRefusal(shell, input.name, now);
            const shell = yield* threads.getThreadShell(targetId);
            const priorMessage = yield* messageReceipt(targetId);
            const accepted = priorMessage?.status === "accepted";
            // Auto keeps the member's model and permissions. A live turn can retain its old mode.
            const memberModelSelection =
              input.target.type === "thread" ? input.modelSelection : undefined;
            const requestedMode =
              input.target.type === "thread" &&
              !shell?.tags?.some((tag) => tag.startsWith("ws-lead:"))
                ? input.runtimeMode
                : undefined;
            const memberQueueOnly =
              queueOnly ||
              (shell !== null && isRuntimeModeAbove(shell.runtimeMode, requestedMode)) ||
              (memberModelSelection !== undefined &&
                shell !== null &&
                !draftModelPickMatchesThread(memberModelSelection, shell.modelSelection));
            let refusal =
              priorMessage?.status === "rejected"
                ? priorMessage.error || "The thread rejected this message."
                : accepted
                  ? undefined
                  : check(shell);
            let storedEvents: ReadonlyArray<OrchestrationV2StoredEvent> = [];
            if (!accepted && !refusal && shell) {
              const memberMode = requestedMode ?? shell.runtimeMode;
              const changingMode = memberMode !== shell.runtimeMode;
              const checkMode = (
                current: OrchestrationV2ThreadShell | null,
                expected: RuntimeMode,
              ) =>
                current?.runtimeMode === expected
                  ? undefined
                  : "That thread's permissions changed. Check them and send again.";
              const guard = (id: CommandId, expected: RuntimeMode) =>
                Effect.provideService(WorkstreamDispatchGuard, {
                  commandId: id,
                  check: (current) => check(current) ?? checkMode(current, expected),
                });
              const aboveLimit = "That thread's permissions exceed this sender's limit.";
              const staleMode =
                destination.type === "thread" && destination.expectedRuntimeMode
                  ? checkMode(shell, destination.expectedRuntimeMode)
                  : undefined;
              if (staleMode) {
                refusal = staleMode;
              } else if (isRuntimeModeAbove(memberMode, (yield* DispatchModeLimit)?.runtimeMode)) {
                refusal = aboveLimit;
              } else if (changingMode) {
                // A retry after rollback must apply the change again, not replay its old receipt.
                const modeCommandId = CommandId.make(`${id}:mode:${NodeCrypto.randomUUID()}`);
                const changed = yield* threads
                  .dispatch({
                    type: "thread.runtime-mode.set",
                    commandId: modeCommandId,
                    threadId: targetId,
                    runtimeMode: memberMode,
                  })
                  .pipe(guard(modeCommandId, shell.runtimeMode), Effect.result);
                if (changed._tag === "Failure") {
                  if (
                    (changed.failure._tag === "OrchestratorCommandRejectedError" ||
                      changed.failure._tag === "OrchestratorDispatchError") &&
                    typeof changed.failure.cause === "string"
                  )
                    refusal = changed.failure.cause;
                  else if (changed.failure._tag === "OrchestratorThreadAboveModeLimitError")
                    refusal = aboveLimit;
                  else return yield* changed.failure;
                }
              }
              if (!refusal) {
                const delivered = yield* Intake.dispatchCommand(
                  {
                    type: "message.dispatch",
                    commandId,
                    messageId,
                    threadId: targetId,
                    ...input.message,
                    modelSelection: memberModelSelection,
                    ...dispatchModeFor(memberQueueOnly),
                    createdBy: "user",
                    creationSource: "web",
                  },
                  { managesProviders: false },
                ).pipe(guard(commandId, memberMode), limitDispatchTo(memberMode), Effect.result);
                // Dispatch can fail after committing either a rejection or a successful send.
                const decision =
                  delivered._tag === "Failure" &&
                  (delivered.failure._tag === "OrchestratorDispatchError" ||
                    delivered.failure._tag === "OrchestratorCommandPreviouslyRejectedError")
                    ? yield* messageReceipt(targetId)
                    : undefined;
                if (
                  changingMode &&
                  delivered._tag === "Failure" &&
                  (decision?.status === "rejected" ||
                    (!decision && Intake.dispatchWasNotAccepted(delivered.failure)))
                ) {
                  const revertId = CommandId.make(`${id}:mode-revert:${NodeCrypto.randomUUID()}`);
                  yield* threads
                    .dispatch({
                      type: "thread.runtime-mode.set",
                      commandId: revertId,
                      threadId: targetId,
                      runtimeMode: shell.runtimeMode,
                    })
                    .pipe(
                      Effect.provideService(WorkstreamDispatchGuard, {
                        commandId: revertId,
                        check: (current) => checkMode(current, memberMode),
                      }),
                      Effect.tapError((cause) =>
                        Effect.logWarning(
                          "Could not restore the thread's mode after a refused send",
                          cause,
                        ),
                      ),
                      Effect.ignore,
                    );
                }
                if (delivered._tag === "Failure") {
                  if (decision?.status === "rejected")
                    refusal = decision.error || "The thread rejected this message.";
                  else if (
                    delivered.failure._tag === "OrchestratorCommandRejectedError" &&
                    typeof delivered.failure.cause === "string"
                  )
                    refusal = delivered.failure.cause;
                  else if (delivered.failure._tag === "OrchestratorThreadAboveModeLimitError")
                    refusal =
                      "That thread is running with broader permissions. Queue your message or wait for the turn to finish.";
                  else return yield* delivered.failure;
                } else storedEvents = delivered.success.storedEvents;
              }
            }
            const replayRun = accepted
              ? (yield* threads.getThreadRecords(targetId, ["runs"])).runs.find(
                  (run) => run.userMessageId === messageId,
                )
              : null;
            const queued =
              storedEvents.length > 0
                ? storedEvents.some(
                    ({ event }) =>
                      event.type === "run.created" && event.payload.status === "queued",
                  )
                : accepted
                  ? replayRun?.status === "queued" && replayRun.id !== shell?.activeRunId
                  : memberQueueOnly && !!shell?.activeRunId;
            status = refusal ? "refused" : queued ? "queued" : "delivered";
            if (refusal) why = refusal;
          }
          const shell = yield* threads.getThreadShell(targetId);
          const receipt: WorkstreamSendReceipt = {
            ...base,
            status,
            environmentId: environment.environmentId,
            threadId: targetId,
            ...(shell ? { title: shell.title } : {}),
            why,
          };
          yield* organizer.saveReceipt(receipt);
          return receipt;
        }).pipe(Effect.uninterruptible),
      );
    },
    Effect.mapError((cause) =>
      isWorkstreamError(cause) ? cause : new WorkstreamError({ stage: "send", cause }),
    ),
  );
  return WorkstreamChat.of({
    send: Effect.fn("WorkstreamChat.send")((input) =>
      organizer.withSendLock(input.sendId, send(input)),
    ),
  });
});

export const layer = Layer.effect(WorkstreamChat, make);

// A send that held the name lock during a rename may have tagged its new thread with the old name.
export const retagStartedAfterRename = Effect.fn("Workstreams.retagStartedAfterRename")(function* (
  from: string,
  to: string,
  operation: string,
) {
  const organizer = yield* Effect.serviceOption(Organizer.WorkstreamOrganizer);
  const threads = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
  if (Option.isNone(organizer) || Option.isNone(threads)) return;
  // Every retained receipt: 50 per name, so up to 100 right after a merge.
  for (const receipt of yield* organizer.value.sends(to, 1000)) {
    if (receipt.status !== "started" || !receipt.threadId) continue;
    const shell = yield* threads.value
      .getThreadShell(receipt.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (!shell?.tags?.includes(`ws:${from}`)) continue;
    for (const [tag, tagged] of [
      [`ws:${to}`, true],
      [`ws:${from}`, false],
    ] as const)
      yield* threads.value.dispatch({
        type: "thread.tag.set",
        commandId: CommandId.make(`ws:retag:${operation}:${shell.id}:${tag}:${tagged}`),
        threadId: shell.id,
        tag,
        tagged,
      });
  }
});
