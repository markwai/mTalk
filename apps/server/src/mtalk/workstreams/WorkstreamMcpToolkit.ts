import { ExistingWorkstreamName, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { readCaller } from "../../mcp/threadAccess.ts";
import { WorkstreamOrganizer } from "./WorkstreamOrganizer.ts";
import { chatReadText } from "./chatRules.ts";
const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagement.ThreadManagementService,
];
const ReadTool = Tool.make("mtalk_workstream_read", {
  description:
    "REQUIRED FIRST CALL on EVERY turn, even without setup instructions: read this Workstream chat’s standing rules, goal, and latest member snapshot. Messages reach you only for workstream-wide answers. Never forward or start member work. Available only to that workstream's lead thread.",
  parameters: Schema.Struct({ name: Schema.optionalKey(ExistingWorkstreamName) }),
  success: Schema.Struct({ text: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWorkstreamTools);
export const WorkstreamToolkit = Toolkit.make(ReadTool);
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
          (input.name === undefined || input.name === snapshot.name
            ? ""
            : `This chat is now named ${snapshot.name}. Use that name from now on.\n`) +
          chatReadText(snapshot),
      };
    }),
  ),
});
