// @effect-diagnostics-next-line nodeBuiltinImport:off -- Stable command identities never include message contents.
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  MessageId,
  ThreadId,
  WorkstreamError,
  type WorkstreamSend,
  type WorkstreamSendReceipt,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Organizer from "./WorkstreamOrganizer.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as Intake from "../../orchestration-v2/ThreadMessageIntake.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as Git from "../../vcs/GitVcsDriver.ts";
import * as SourceControl from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { WorkstreamDispatchGuard } from "./dispatchGuard.ts";
import { workstreamTargetRefusal } from "./delivery.ts";
import { LEAD_TURN_HINT } from "./chatRules.ts";

const isWorkstreamError = Schema.is(WorkstreamError);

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
      const base = {
        sendId: input.sendId,
        name: input.name,
        text: input.message.text.slice(0, 1000),
        attachmentCount: input.message.attachments.length,
        auto: input.target.type === "auto",
        createdAt: DateTime.formatIso(yield* DateTime.now),
      };
      const savedDecision = yield* organizer.sendDecision(input.sendId);
      const route =
        savedDecision ??
        (input.target.type === "auto"
          ? yield* organizer.route(snapshot, input.message.text, environment.environmentId)
          : {
              target: input.target.type === "thread" ? input.target.threadId : "new",
              why: "You chose it",
            });
      if (!savedDecision) yield* organizer.saveSendDecision(input.sendId, route);
      if (!(yield* organizer.chatRead(input.name))) {
        const receipt: WorkstreamSendReceipt = {
          ...base,
          status: "refused",
          why: "This workstream was renamed. Send again.",
        };
        yield* organizer.saveReceipt(receipt);
        return receipt;
      }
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
      return yield* Effect.gen(function* () {
        let why = route.why;
        let targetId: ThreadId;
        let status: WorkstreamSendReceipt["status"];
        if (route.target === "new" || route.target === "answer") {
          const memberProjects = snapshot.members.filter(
            (m) => m.environmentId === environment.environmentId && m.projectId,
          );
          const common = memberProjects.toSorted(
            (a, b) =>
              memberProjects.filter((m) => m.projectId === b.projectId).length -
              memberProjects.filter((m) => m.projectId === a.projectId).length,
          )[0]?.projectId;
          const projectId =
            (route.target === "answer" ? input.scratchProjectId : (input.projectId ?? common)) ??
            input.scratchProjectId ??
            input.projectId;
          if (!projectId) return yield* new WorkstreamError({ stage: "project-missing" });
          const modelSelection =
            input.modelSelection ??
            (yield* (yield* ServerSettings.ServerSettingsService).getSettings)
              .defaultModelSelection;
          if (!modelSelection) return yield* new WorkstreamError({ stage: "model-missing" });
          targetId = ThreadId.make(`${id}:${route.target}`);
          if (route.target === "answer") {
            const claimed = yield* organizer.lead(input.name);
            const shell = claimed
              ? yield* threads.getThreadShell(claimed).pipe(Effect.orElseSucceed(() => null))
              : null;
            const renamed = yield* renamedReceipt;
            if (renamed) return renamed;
            if (shell && !shell.archivedAt && !shell.deletedAt) targetId = shell.id;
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
                runtimeMode: input.runtimeMode ?? "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                createdBy: "user",
                creationSource: "web",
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
                    .pipe(Effect.orDie),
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
            if (input.runtimeMode && input.runtimeMode !== shell?.runtimeMode)
              yield* threads.dispatch({
                type: "thread.runtime-mode.set",
                commandId: CommandId.make(`${id}:lead-mode`),
                threadId: targetId,
                runtimeMode: input.runtimeMode,
              });
            yield* Intake.dispatchCommand(
              {
                type: "message.dispatch",
                commandId,
                messageId,
                threadId: targetId,
                ...input.message,
                text: `${input.message.text}\n\n${LEAD_TURN_HINT}`,
                modelSelection,
                dispatchMode: { type: "queue_after_active" },
                explicitQueue: true,
                createdBy: "user",
                creationSource: "web",
              },
              { managesProviders: false },
            );
            status = "answered";
            why = "No thread fit this, so the workstream chat is answering";
          } else {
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
            const workspaceStrategy = yield* Effect.gen(function* () {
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
                  ? yield* provider.getDefaultBranch({ cwd }).pipe(Effect.orElseSucceed(() => null))
                  : null);
              if (hasOrigin && !branch) {
                for (const candidate of ["main", "master"]) {
                  const exists = yield* git
                    .execute({
                      operation: "Workstreams.defaultBranch",
                      cwd,
                      args: ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${candidate}`],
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
                for (const candidate of [configured?.stdout.trim(), "main", "master"]) {
                  if (candidate && branches.includes(candidate)) {
                    branch = candidate;
                    break;
                  }
                }
              }
              const workspaceStrategy = branch
                ? {
                    type: "worktree" as const,
                    baseRef: hasOrigin ? `origin/${branch.replace(/^origin\//, "")}` : branch,
                    startFromOrigin: hasOrigin,
                  }
                : { type: "root" as const };
              if (!branch) why += "; no default branch, so this uses the project folder";
              return workspaceStrategy;
            });
            const renamed = yield* renamedReceipt;
            if (renamed) return renamed;
            yield* Intake.launchThread({
              commandId: CommandId.make(`${id}:launch`),
              threadId: targetId,
              projectId,
              title: input.message.text.trim().split("\n")[0]!.slice(0, 100) || "Workstream task",
              generateTitle: true,
              modelSelection,
              runtimeMode: input.runtimeMode ?? "full-access",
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
          const member = snapshot.members.find((m) => m.threadId === targetId);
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
          const accepted = yield* threads.hasReceipt(commandId);
          let refusal = accepted ? undefined : check(shell);
          if (!accepted && !refusal) {
            const renamed = yield* renamedReceipt;
            if (renamed) return renamed;
            if (input.runtimeMode && input.runtimeMode !== shell?.runtimeMode)
              yield* threads.dispatch({
                type: "thread.runtime-mode.set",
                commandId: CommandId.make(`${id}:mode`),
                threadId: targetId,
                runtimeMode: input.runtimeMode,
              });
            const delivered = yield* Intake.dispatchCommand(
              {
                type: "message.dispatch",
                commandId,
                messageId,
                threadId: targetId,
                ...input.message,
                modelSelection: input.modelSelection,
                dispatchMode: { type: "queue_after_active" },
                explicitQueue: true,
                createdBy: "user",
                creationSource: "web",
              },
              { managesProviders: false },
            ).pipe(
              Effect.provideService(WorkstreamDispatchGuard, { commandId, check }),
              Effect.result,
            );
            if (delivered._tag === "Failure") {
              if (
                delivered.failure._tag === "OrchestratorCommandRejectedError" &&
                typeof delivered.failure.cause === "string"
              )
                refusal = delivered.failure.cause;
              else return yield* delivered.failure;
            }
          }
          const replayRun = accepted
            ? (yield* threads.getThreadRecords(targetId, ["runs"])).runs.find(
                (run) => run.userMessageId === messageId,
              )
            : null;
          const queued = accepted
            ? replayRun?.status === "queued" && replayRun.id !== shell?.activeRunId
            : !!shell?.activeRunId;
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
      }).pipe(Effect.uninterruptible);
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
