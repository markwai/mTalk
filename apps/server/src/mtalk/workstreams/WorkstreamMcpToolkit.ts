import {
  EnvironmentId,
  MessageId,
  ProjectId,
  WorkstreamForward,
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

import { assertWorkstreamLink } from "./linkAccess.ts";

const encodeIdentity = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeData = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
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
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWorkstreamTools);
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
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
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
    "Start a member with the user's verified original sourceMessageId as its first message. Defaults to the most common member project on this machine. The user's connected page creates and opens it; no setup turn. Remote starts require a full-access link and the device's own operating connection.",
  parameters: StartParameters,
  success: ForwardTool.successSchema,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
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
      const { snapshot, service } = yield* lead;
      const failures = yield* service
        .failures(snapshot.leadThreadId)
        .pipe(Effect.mapError(() => fail("Could not read delivery failures.")));
      const failureText = yield* encodeData(
        failures.map(({ threadId, reason }) => ({ threadId, reason })),
      ).pipe(Effect.mapError(() => fail("Could not encode failures.")));
      return {
        text:
          (input.name === snapshot.name
            ? ""
            : `This chat is now named ${snapshot.name}. Use that name from now on.\n`) +
          chatReadText(snapshot) +
          (failures.length ? `\nRecent delivery failures: ${failureText}` : ""),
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
      if (member && !member.reachable)
        return yield* fail(`Can't reach ${member.machine} from this device`);
      if (!member || /approval|question|settled|archived|deleted/.test(member.state))
        return yield* fail("Target is not an active reachable member, or is awaiting Mark.");
      if (input.targetEnvironmentId !== caller.scope.environmentId)
        yield* assertWorkstreamLink(input.targetEnvironmentId);
      else {
        const target = yield* caller.threads
          .getThreadShell(input.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (
          !target ||
          target.archivedAt ||
          target.deletedAt ||
          target.settledAt ||
          target.pendingRuntimeRequest
        )
          return yield* fail("Target is unavailable, settled, or awaiting Mark.");
      }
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
      const id = yield* encodeIdentity([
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
  mtalk_workstream_start: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { caller, service, snapshot } = yield* lead;
      yield* assertFullAccess(caller, "Starting as Mark requires full access in default mode.");
      const environmentId =
        input.environmentId ?? input.projectRef?.environmentId ?? caller.scope.environmentId;
      if (input.projectRef && input.projectRef.environmentId !== environmentId)
        return yield* fail("Project and machine must agree.");
      if (environmentId !== caller.scope.environmentId) yield* assertWorkstreamLink(environmentId);
      const projects = snapshot.members.filter(
        (m) => m.environmentId === environmentId && m.projectId,
      );
      const counts = new Map<string, number>();
      for (const m of projects) counts.set(m.projectId!, (counts.get(m.projectId!) ?? 0) + 1);
      const common = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
      const projectId =
        input.projectRef?.projectId ??
        (common
          ? ProjectId.make(common)
          : environmentId === caller.scope.environmentId
            ? caller.caller!.projectId
            : undefined);
      if (!projectId) return yield* fail("Choose a project on the target machine.");
      const messages = yield* caller.threads
        .getMessagesById(snapshot.leadThreadId, [input.sourceMessageId])
        .pipe(Effect.mapError(() => fail("Could not read the original message.")));
      const source = yield* Effect.try({
        try: () => forwardSourceMessage(messages.get(input.sourceMessageId), snapshot.leadThreadId),
        catch: (e) => fail(String(e)),
      });
      if (source.attachments.length && environmentId !== caller.scope.environmentId)
        return yield* fail("Attachments cannot yet be copied to this machine.");
      const id = yield* encodeIdentity([
        snapshot.leadThreadId,
        input.sourceMessageId,
        "start",
        environmentId,
        projectId,
      ]).pipe(Effect.mapError(() => fail("Could not encode start identity.")));
      const threadId = ThreadId.make(`ws:start:${id}`);
      const item: WorkstreamForward = {
        id,
        kind: "start",
        name: snapshot.name,
        leadThreadId: snapshot.leadThreadId,
        environmentId,
        threadId,
        projectId,
        title: input.title ?? source.text.slice(0, 80),
        modelSelection: caller.caller!.modelSelection,
        sourceMessageId: input.sourceMessageId,
        text: source.text,
        attachments: source.attachments,
      };
      yield* service
        .enqueue(item)
        .pipe(Effect.mapError(() => fail("Could not queue the new thread.")));
      return {
        id,
        environmentId,
        threadId,
        status: "pending",
        workstreamSend: { environmentId, threadId, text: source.text, forwardId: id },
      };
    }),
  ),
});
