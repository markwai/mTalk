import {
  EnvironmentId,
  MessageId,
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
import { chatReadText, forwardSourceMessage, canForwardNewMember } from "./chatRules.ts";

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
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const ForwardTool = Tool.make("mtalk_workstream_forward", {
  description:
    "Forward an original USER message from this Workstream lead to an active member, unchanged and as the user. Takes only its sourceMessageId and target identity, NEVER free text. Queues through the user's connected page; never steers or answers approvals. Agent-written messages must use t3_thread_send with mode queue.",
  parameters: ForwardParameters,
  success: Schema.Struct({
    id: Schema.String,
    environmentId: EnvironmentId,
    threadId: ThreadId,
    status: Schema.String,
    workstreamSend: Schema.Struct({
      environmentId: EnvironmentId,
      threadId: ThreadId,
      text: Schema.String,
      forwardId: Schema.String,
      bestGuess: Schema.optionalKey(Schema.Boolean),
    }),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
export const WorkstreamToolkit = Toolkit.make(ReadTool, ForwardTool);
const fail = (message: string) => new OrchestratorMcpFailure({ code: "invalid_request", message });
const lead = Effect.gen(function* () {
  const caller = yield* readCaller();
  if (!caller.caller || !caller.scope.thread)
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
      const member = snapshot.members.find(
        (m) => m.environmentId === input.targetEnvironmentId && m.threadId === input.threadId,
      );
      const localTarget =
        input.targetEnvironmentId === caller.scope.environmentId
          ? yield* caller.threads
              .getThreadShell(input.threadId)
              .pipe(Effect.orElseSucceed(() => null))
          : null;
      const localLaunch =
        localTarget &&
        !member &&
        canForwardNewMember(
          snapshot.name,
          localTarget.tags ?? [],
          !!localTarget.archivedAt ||
            !!localTarget.deletedAt ||
            !!localTarget.settledAt ||
            !!localTarget.pendingRuntimeRequest,
        )
          ? (yield* service
              .evidence([input.threadId])
              .pipe(Effect.mapError(() => fail("Could not verify the new thread's origin.")))).some(
              (e) =>
                e.launchedBy?.threadId === snapshot.leadThreadId &&
                e.launchedBy.environmentId === caller.scope.environmentId &&
                !e.scheduled,
            )
          : false;
      if (
        (!member && !localLaunch) ||
        (member && (!member.reachable || /approval|question|settled|archived/.test(member.state)))
      )
        return yield* fail(
          "Target is unavailable, settled, or awaiting Mark. Show its request; offer a new thread if unreachable.",
        );
      const messages = yield* caller.threads
        .getMessagesById(snapshot.leadThreadId, [input.sourceMessageId])
        .pipe(Effect.mapError(() => fail("Could not read the original message.")));
      const source = yield* Effect.try({
        try: () => forwardSourceMessage(messages.get(input.sourceMessageId), snapshot.leadThreadId),
        catch: (e) => fail(String(e)),
      });
      if (source.attachments.length && input.targetEnvironmentId !== caller.scope.environmentId)
        return yield* fail(
          "Attachments cannot yet be copied to this machine. Open the target and send them there.",
        );
      const id = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)))([
        snapshot.leadThreadId,
        input.sourceMessageId,
        input.targetEnvironmentId,
        input.threadId,
      ]).pipe(Effect.mapError(() => fail("Could not encode the forwarding identity.")));
      yield* service
        .enqueue({
          id,
          leadThreadId: snapshot.leadThreadId,
          environmentId: input.targetEnvironmentId,
          threadId: input.threadId,
          sourceMessageId: input.sourceMessageId,
          text: source.text,
          attachments: source.attachments,
        })
        .pipe(Effect.mapError(() => fail("Could not queue the forward.")));
      return {
        id,
        environmentId: input.targetEnvironmentId,
        threadId: input.threadId,
        status: "pending delivery through the user's page",
        workstreamSend: {
          environmentId: input.targetEnvironmentId,
          threadId: input.threadId,
          text: source.text,
          forwardId: id,
          ...(input.bestGuess ? { bestGuess: true } : {}),
        },
      };
    }),
  ),
});
