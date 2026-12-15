import {
  type MtalkConfigDiff,
  MtalkConfigReadInput,
  MtalkConfigReadResult,
  MtalkConfigSchemaInput,
  MtalkConfigSchemaResult,
  MtalkConfigUpdateInput,
  MtalkConfigUpdateResult,
  MtalkConfigChangesResult,
  MtalkConfigRevertInput,
  MtalkDocsSearchInput,
  MtalkDocsSearchResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { isUsageChange } from "./usageConfig.ts";
import { configJson } from "./json.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as Invocation from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { assertLiveCaller, loadCaller } from "../../mcp/threadAccess.ts";
import { callerLinkOrigin } from "../../mcp/linkOrigin.ts";
import * as ClientInput from "../../mcp/McpClientInput.ts";
import { MtalkConfigService, type ConfigCaller } from "./MtalkConfigService.ts";

const dependencies = [
  Invocation.McpInvocationContext,
  ThreadManagement.ThreadManagementService,
  SecretRequests.SecretRequests,
];
const shared = { failure: OrchestratorMcpFailure, failureMode: "return" as const, dependencies };
const readTool = Tool.make("mtalk_config_read", {
  ...shared,
  description:
    "Read this Mac's mTalk serverSettings, keybindings, mcpServers or fleetProfile. Secrets return {stored:true}. Device preferences live in that device's Settings.",
  parameters: MtalkConfigReadInput,
  success: MtalkConfigReadResult,
}).annotate(Tool.Readonly, true);
const schemaTool = Tool.make("mtalk_config_schema", {
  ...shared,
  description:
    "Get JSON Schemas generated from this running mTalk version's config contracts. Read before editing settings; never hand-edit settings.json or a database.",
  parameters: MtalkConfigSchemaInput,
  success: MtalkConfigSchemaResult,
}).annotate(Tool.Readonly, true);
const updateTool = Tool.make("mtalk_config_update", {
  ...shared,
  description:
    "Change mTalk config with action update, or confirm a pendingId via the in-app owner approval prompt. Tier 1 preferences apply with undo; tier 2 code, Labs, MCP and config repo changes require the owner's explicit approval of the exact diff (never confirm via CLI). Tier 3 auth, tunnels, sessions, sign-out, deletions and uninstall are refused: use the manual UI. Never paste secrets; use request_secret. Supervised, plan mode and linked callers cannot write. Use a dotted path for serverSettings/fleetProfile. validateOnly checks without applying.",
  parameters: Schema.Union([
    Schema.Struct({ action: Schema.Literal("update"), ...MtalkConfigUpdateInput.fields }),
    Schema.Struct({ action: Schema.Literal("confirm"), pendingId: Schema.String }),
  ]),
  success: MtalkConfigUpdateResult,
});
const changesTool = Tool.make("mtalk_config_changes", {
  ...shared,
  description:
    "List 30 days of mTalk config changes and pending previews (action list), or undo a changeId (action revert). Undo refuses to overwrite newer config. Code-running undo requires the owner's approval.",
  parameters: Schema.Union([
    Schema.Struct({ action: Schema.Literal("list") }),
    Schema.Struct({ action: Schema.Literal("revert"), ...MtalkConfigRevertInput.fields }),
  ]),
  success: Schema.Union([MtalkConfigChangesResult, MtalkConfigUpdateResult]),
});
const docsTool = Tool.make("mtalk_docs_search", {
  ...shared,
  description:
    "Search mTalk's bundled guides (Settings chat, remote access, keybindings, project settings, and secrets). No network calls or telemetry.",
  parameters: MtalkDocsSearchInput,
  success: MtalkDocsSearchResult,
}).annotate(Tool.Readonly, true);
export const AppToolkit = Toolkit.make(readTool, schemaTool, updateTool, changesTool, docsTool);
const failure = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
const service = Effect.serviceOption(MtalkConfigService).pipe(
  Effect.flatMap(
    Option.match({
      onNone: () =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "mTalk config service is unavailable.",
          }),
        ),
      onSome: Effect.succeed,
    }),
  ),
);
const caller = Effect.gen(function* () {
  const loaded = yield* loadCaller();
  yield* assertLiveCaller(loaded);
  const linked = callerLinkOrigin(loaded) !== undefined || loaded.scope.client?.linked === true;
  const unrestricted =
    loaded.scope.runtimeModeCeiling === undefined ||
    loaded.scope.runtimeModeCeiling === "full-access";
  return {
    actor: loaded.scope.thread?.threadId ?? "outside-client",
    live: loaded.caller !== undefined,
    ...(loaded.caller && unrestricted
      ? { projectId: loaded.caller.projectId, requests: yield* SecretRequests.SecretRequests }
      : {}),
    runtimeMode:
      loaded.scope.runtimeModeCeiling === "approval-required"
        ? "approval-required"
        : loaded.limits.runtimeMode,
    interactionMode: loaded.limits.interactionMode,
    canReadFiles:
      unrestricted &&
      loaded.limits.runtimeMode === "full-access" &&
      loaded.limits.interactionMode === "default",
    linked,
  } satisfies ConfigCaller;
});
const approval = Effect.fn("MtalkConfigService.approveMcp")(function* (
  state: string,
  diff: MtalkConfigDiff,
) {
  // Only an adapter that records the owner's answer can approve a credential destination.
  if (isUsageChange(diff)) {
    const sessions = Option.getOrUndefined(
      yield* Effect.serviceOption(ClientInput.McpClientInput),
    )?.sessions;
    const { thread } = yield* Invocation.McpInvocationContext;
    if (
      !thread ||
      !sessions ||
      !(yield* sessions.areApprovalRequestsShown(thread.providerInstanceId))
    )
      return yield* failure({
        message: "Approve or undo usage sources in Settings → Recent changes on this Mac.",
      });
  }
  const result = yield* ClientInput.askApproval({
    key: "mtalk-config",
    state,
    message: `Approve this exact mTalk config change?\n${yield* configJson(diff).pipe(Effect.mapError(failure))}`,
  });
  if (result !== "accepted")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        result === "asked"
          ? "Waiting for the owner's approval. Resume this same action after the owner answers."
          : "No owner approval. Nothing was changed; use Settings to review the change.",
    });
});
export const handlersLayer = McpToolAccess.toLayer(AppToolkit, {
  mtalk_config_read: McpToolAccess.reads((input) =>
    Effect.flatMap(service, (s) => s.read(input)).pipe(Effect.mapError(failure)),
  ),
  mtalk_config_schema: McpToolAccess.reads((input) =>
    Effect.flatMap(service, (s) => s.schema(input.scope, input.path)).pipe(
      Effect.mapError(failure),
    ),
  ),
  mtalk_docs_search: McpToolAccess.reads((input) =>
    Effect.flatMap(service, (s) => s.docsSearch(input.query)),
  ),
  mtalk_config_update: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const s = yield* service;
      const who = yield* caller;
      if (input.action === "update")
        return yield* s.update(input, who).pipe(Effect.mapError(failure));
      // Validate access before asking; an approval never raises a caller's mode or link ceiling.
      yield* s.assertCanWrite(who).pipe(Effect.mapError(failure));
      const pending = (yield* s
        .changes({ includeTokens: false })
        .pipe(Effect.mapError(failure))).pending.find((p) => p.pendingId === input.pendingId);
      if (!pending)
        return yield* failure({
          message: "Pending change expired or was consumed. Request a fresh diff.",
        });
      yield* approval(`confirm:${pending.pendingId}`, pending.diff);
      return yield* s
        .confirm({ pendingId: input.pendingId }, { ...(yield* caller), human: true })
        .pipe(Effect.mapError(failure));
    }),
  ),
  mtalk_config_changes: McpToolAccess.readsOrWrites(
    (input) => input.action === "revert",
    (input) =>
      Effect.gen(function* () {
        const s = yield* service;
        if (input.action === "list")
          return yield* s.changes({ includeTokens: false }).pipe(Effect.mapError(failure));
        const who = yield* caller;
        const change = (yield* s
          .changes({ includeTokens: false, limit: 200 })
          .pipe(Effect.mapError(failure))).changes.find((c) => c.changeId === input.changeId);
        if (change?.tier === "tier2") {
          yield* s.assertCanWrite(who).pipe(Effect.mapError(failure));
          yield* approval(`revert:${input.changeId}`, {
            ...change.diff,
            before: change.diff.after,
            after: change.diff.before,
          });
          return yield* s
            .revert(input.changeId, { ...(yield* caller), human: true })
            .pipe(Effect.mapError(failure));
        }
        return yield* s.revert(input.changeId, who).pipe(Effect.mapError(failure));
      }),
  ),
});
