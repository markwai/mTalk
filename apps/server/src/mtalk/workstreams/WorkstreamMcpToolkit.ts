import {
  EnvironmentId,
  MessageId,
  ProjectId,
  CommandId,
  ThreadId,
  ExistingWorkstreamName,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { readCaller, assertFullAccess } from "../../mcp/threadAccess.ts";
import { WorkstreamOrganizer } from "./WorkstreamOrganizer.ts";
import { chatReadText, forwardSourceMessage } from "./chatRules.ts";

// @effect-diagnostics-next-line nodeBuiltinImport:off -- Stable local command identities, with no raw source data in IDs.
import * as NodeCrypto from "node:crypto";
import * as Project from "../../project/ProjectService.ts";
import { WorkstreamDispatchGuard } from "./dispatchGuard.ts";
import { workstreamTargetRefusal } from "./delivery.ts";

const encodeIdentity = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagement.ThreadManagementService,
];
export const ForwardParameters = Schema.Struct({
  targetEnvironmentId: EnvironmentId,
  threadId: ThreadId,
  sourceMessageId: MessageId,
  bestGuess: Schema.optionalKey(Schema.Boolean),
  message: Schema.optionalKey(Schema.Never),
  text: Schema.optionalKey(Schema.Never),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
const ReadTool = Tool.make("mtalk_workstream_read", {
  description:
    "At the start of EVERY Workstream chat turn read its standing rules, goal, and latest member snapshot. Available only to that workstream's lead thread.",
  parameters: Schema.Struct({ name: ExistingWorkstreamName }),
  success: Schema.Struct({ text: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWorkstreamTools);
const ForwardTool = Tool.make("mtalk_workstream_forward", {
  description:
    "Forward an original USER message from this Workstream lead to an active member, unchanged and as the user. Takes only its sourceMessageId and target identity, NEVER free text. Delivers synchronously on this Mac; refuses other Macs. Never steers or answers approvals.",
  parameters: ForwardParameters,
  success: Schema.Struct({
    status: Schema.Literals(["delivered", "refused"]),
    reason: Schema.optionalKey(Schema.String),
    environmentId: Schema.optionalKey(EnvironmentId),
    threadId: Schema.optionalKey(ThreadId),
    workstreamSend: Schema.optionalKey(
      Schema.Struct({
        environmentId: EnvironmentId,
        threadId: ThreadId,
        text: Schema.String,
        forwardId: Schema.String,
        status: Schema.Literals(["delivered", "refused"]),
        reason: Schema.optionalKey(Schema.String),
        bestGuess: Schema.optionalKey(Schema.Boolean),
        started: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWorkstreamTools);
export const StartParameters = Schema.Struct({
  sourceMessageId: MessageId,
  projectRef: Schema.optionalKey(
    Schema.Struct({ environmentId: EnvironmentId, projectId: ProjectId }),
  ),
  environmentId: Schema.optionalKey(EnvironmentId),
  title: Schema.optionalKey(Schema.String),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
const StartTool = Tool.make("mtalk_workstream_start", {
  description:
    "Start a member with the user's verified original sourceMessageId as its first message. Defaults to the most common member project on this machine. The server creates and sends on this Mac, with no setup turn. Refuses other Macs.",
  parameters: StartParameters,
  success: ForwardTool.successSchema,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [...dependencies, Project.ProjectService],
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWorkstreamTools);
export const WorkstreamToolkit = Toolkit.make(ReadTool, ForwardTool, StartTool);
const fail = (message: string) => new OrchestratorMcpFailure({ code: "invalid_request", message });
const lead = Effect.gen(function* () {
  const caller = yield* readCaller();
  if (!caller.caller || !caller.scope.thread || caller.scope.thread.subagent)
    return yield* fail("Only a Workstream lead may call this tool.");
  const name = (caller.caller.tags ?? []).findLast((t) => t.startsWith("ws-lead:"))?.slice(8);
  if (!name) return yield* fail("Only a Workstream lead may call this tool.");
  const available = yield* Effect.serviceOption(WorkstreamOrganizer);
  if (Option.isNone(available)) return yield* fail("Workstreams is unavailable on this server.");
  const service = available.value;
  const snapshot = yield* service
    .chatRead(name)
    .pipe(Effect.mapError(() => fail("The page must refresh this workstream before sending.")));
  if (!snapshot || snapshot.leadThreadId !== caller.caller.id)
    return yield* fail("No snapshot for this lead. Open the workstream page and retry.");
  return { caller, service, snapshot };
});
export const handlersLayer = McpToolAccess.toLayer(WorkstreamToolkit, {
  mtalk_workstream_read: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { snapshot } = yield* lead;
      return {
        text:
          (input.name === snapshot.name
            ? ""
            : `This chat is now named ${snapshot.name}. Use that name from now on.\n`) +
          chatReadText(snapshot),
      };
    }),
  ),
  mtalk_workstream_forward: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { caller, service, snapshot } = yield* lead;
      yield* assertFullAccess(caller, "Forwarding as Mark requires full access in default mode.");
      const messages = yield* caller.threads
        .getMessagesById(snapshot.leadThreadId, [input.sourceMessageId])
        .pipe(Effect.mapError(() => fail("Could not read the original message.")));
      const liveLead = yield* caller.threads
        .getThreadShell(snapshot.leadThreadId)
        .pipe(Effect.mapError(() => fail("Could not read the active turn.")));
      const source = yield* Effect.try({
        try: () =>
          forwardSourceMessage(
            messages.get(input.sourceMessageId),
            snapshot.leadThreadId,
            liveLead?.activeRunId ?? null,
          ),
        catch: () => fail("Only an original user message from the active turn can be forwarded."),
      });
      const id = yield* stableId([
        snapshot.leadThreadId,
        input.sourceMessageId,
        input.targetEnvironmentId,
        input.threadId,
      ]);
      const send = {
        environmentId: input.targetEnvironmentId,
        threadId: input.threadId,
        text: source.text,
        forwardId: id,
        ...(input.bestGuess ? { bestGuess: true } : {}),
      };
      const delivery = yield* Effect.gen(function* () {
        if (input.targetEnvironmentId !== caller.scope.environmentId) {
          const machine =
            snapshot.members.find((m) => m.environmentId === input.targetEnvironmentId)?.machine ||
            input.targetEnvironmentId;
          return yield* fail(
            `That thread is on ${machine}; open it beside the chat to message it there`,
          );
        }
        const evidence = yield* service
          .evidence([input.threadId])
          .pipe(Effect.mapError(() => fail("Could not verify membership.")));
        const launched = evidence.some(
          (m) =>
            m.threadId === input.threadId &&
            m.launchedBy?.environmentId === caller.scope.environmentId &&
            m.launchedBy.threadId === snapshot.leadThreadId,
        );
        const check = (shell: Parameters<typeof workstreamTargetRefusal>[0]) =>
          workstreamTargetRefusal(shell, snapshot.name, launched);
        const target = yield* caller.threads
          .getThreadShell(input.threadId)
          .pipe(Effect.mapError(() => fail("Target is unavailable.")));
        const reason = check(target);
        if (reason) return yield* fail(reason);
        const commandId = CommandId.make(`ws:forward:${id}`);
        yield* caller.threads
          .dispatch({
            type: "message.dispatch",
            commandId,
            threadId: input.threadId,
            messageId: MessageId.make(`ws:forward:${id}`),
            text: source.text,
            attachments: source.attachments,
            dispatchMode: { type: "queue_after_active" },
            explicitQueue: true,
            createdBy: "user",
            creationSource: source.creationSource === "mobile" ? "mobile" : "web",
          })
          .pipe(
            Effect.provideService(WorkstreamDispatchGuard, { commandId, check }),
            Effect.mapError((error) =>
              fail(
                error._tag === "OrchestratorCommandRejectedError" && typeof error.cause === "string"
                  ? error.cause
                  : "Could not send to this thread.",
              ),
            ),
          );
      }).pipe(Effect.result);
      const state =
        delivery._tag === "Success"
          ? { status: "delivered" as const }
          : { status: "refused" as const, reason: delivery.failure.message };
      return {
        ...state,
        environmentId: input.targetEnvironmentId,
        threadId: input.threadId,
        workstreamSend: { ...send, ...state },
      };
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed({ status: "refused" as const, reason: error.message }),
      ),
    ),
  ),
  mtalk_workstream_start: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { caller, snapshot } = yield* lead;
      yield* assertFullAccess(caller, "Starting as Mark requires full access in default mode.");
      const environmentId =
        input.environmentId ?? input.projectRef?.environmentId ?? caller.scope.environmentId;
      if (
        environmentId !== caller.scope.environmentId ||
        (input.projectRef && input.projectRef.environmentId !== caller.scope.environmentId)
      ) {
        const remote =
          environmentId !== caller.scope.environmentId
            ? environmentId
            : input.projectRef!.environmentId;
        const machine = snapshot.members.find((m) => m.environmentId === remote)?.machine || remote;
        return yield* fail(
          `That project is on ${machine}; open a thread beside the chat to message it there`,
        );
      }
      const projects = yield* Project.ProjectService;
      const counts = new Map<ProjectId, number>();
      for (const m of snapshot.members)
        if (m.environmentId === environmentId && m.projectId)
          counts.set(m.projectId, (counts.get(m.projectId) ?? 0) + 1);
      const candidates = [
        ...new Set([
          ...(input.projectRef ? [input.projectRef.projectId] : []),
          ...[...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([id]) => id),
          caller.caller!.projectId,
        ]),
      ];
      let projectId: ProjectId | undefined;
      for (const id of candidates) {
        const project = yield* projects
          .getById(id)
          .pipe(Effect.mapError(() => fail("Could not validate the project.")));
        if (Option.isSome(project)) {
          projectId = id;
          break;
        }
      }
      if (!projectId) return yield* fail("Choose a project that exists on this Mac.");
      const messages = yield* caller.threads
        .getMessagesById(snapshot.leadThreadId, [input.sourceMessageId])
        .pipe(Effect.mapError(() => fail("Could not read the original message.")));
      const liveLead = yield* caller.threads
        .getThreadShell(snapshot.leadThreadId)
        .pipe(Effect.mapError(() => fail("Could not read the active turn.")));
      const source = yield* Effect.try({
        try: () =>
          forwardSourceMessage(
            messages.get(input.sourceMessageId),
            snapshot.leadThreadId,
            liveLead?.activeRunId ?? null,
          ),
        catch: () => fail("Only an original user message from the active turn can start a member."),
      });
      const id = yield* stableId([
        snapshot.leadThreadId,
        input.sourceMessageId,
        "start",
        environmentId,
        projectId,
      ]);
      const threadId = ThreadId.make(`ws:start:${id}`);
      yield* caller.threads
        .dispatch({
          type: "thread.create",
          commandId: CommandId.make(`ws:create:${id}`),
          threadId,
          projectId,
          title: (input.title?.trim() || source.text.trim() || snapshot.name.trim() || "Workstream")
            .slice(0, 80)
            .trim(),
          titleRenamed: true,
          tags: [`ws:${snapshot.name}`],
          modelSelection: caller.caller!.modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: source.creationSource === "mobile" ? "mobile" : "web",
        })
        .pipe(Effect.mapError(() => fail("Could not create the thread.")));
      const send = { environmentId, threadId, text: source.text, forwardId: id, started: true };
      const commandId = CommandId.make(`ws:forward:${id}`);
      const delivered = yield* caller.threads
        .dispatch({
          type: "message.dispatch",
          commandId,
          threadId,
          messageId: MessageId.make(`ws:forward:${id}`),
          text: source.text,
          attachments: source.attachments,
          dispatchMode: { type: "queue_after_active" },
          explicitQueue: true,
          createdBy: "user",
          creationSource: source.creationSource === "mobile" ? "mobile" : "web",
        })
        .pipe(
          Effect.provideService(WorkstreamDispatchGuard, {
            commandId,
            check: (shell) => workstreamTargetRefusal(shell, snapshot.name, false),
          }),
          Effect.result,
        );
      const state =
        delivered._tag === "Success"
          ? { status: "delivered" as const }
          : {
              status: "refused" as const,
              reason: "Could not send the first message. Retry to send it.",
            };
      return { ...state, environmentId, threadId, workstreamSend: { ...send, ...state } };
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed({ status: "refused" as const, reason: error.message }),
      ),
    ),
  ),
});

const stableId = Effect.fn("Workstreams.deliveryIdentity")(function* (parts: readonly string[]) {
  const key = yield* encodeIdentity(parts).pipe(
    Effect.mapError(() => fail("Could not encode delivery identity.")),
  );
  return NodeCrypto.createHash("sha256").update(key).digest("hex").slice(0, 24);
});
