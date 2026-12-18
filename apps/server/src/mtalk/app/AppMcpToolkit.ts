import {
  MtalkConfigError,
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
  type SecretRef,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as Invocation from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { assertLiveCaller, loadCaller } from "../../mcp/threadAccess.ts";
import { callerLinkOrigin } from "../../mcp/linkOrigin.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import { MtalkConfigService, type ConfigCaller } from "./MtalkConfigService.ts";

const dependencies = [Invocation.McpInvocationContext, ThreadManagement.ThreadManagementService];
const shared = { failure: OrchestratorMcpFailure, failureMode: "return" as const, dependencies };
const readTool = Tool.make("velo_config_read", {
  ...shared,
  description:
    "Read this Mac's Velo serverSettings, keybindings, mcpServers or fleetProfile. Secrets return {stored:true}. Device preferences live in that device's Settings.",
  parameters: MtalkConfigReadInput,
  success: MtalkConfigReadResult,
}).annotate(Tool.Readonly, true);
const schemaTool = Tool.make("velo_config_schema", {
  ...shared,
  description:
    "Get JSON Schemas generated from this running Velo version's config contracts. Read before editing settings; never hand-edit settings.json or a database.",
  parameters: MtalkConfigSchemaInput,
  success: MtalkConfigSchemaResult,
}).annotate(Tool.Readonly, true);
const updateTool = Tool.make("velo_config_update", {
  ...shared,
  description:
    "Change Velo config (action update) with 30-day undo; any schema-valid path applies immediately. For secrets, use { secretRef, prefix? } from request_secret, { stored: true }, or vault { provider, reference }; secrets stay in Velo's 0600 secret store and are redacted in diffs. Requires a live full-access thread outside plan mode; linked callers cannot write. validateOnly checks without applying or consuming secretRefs.",
  parameters: Schema.Union([
    Schema.Struct({ action: Schema.Literal("update"), ...MtalkConfigUpdateInput.fields }),
    Schema.Struct({ action: Schema.Literal("confirm"), pendingId: Schema.String }),
  ]),
  success: MtalkConfigUpdateResult,
});
const changesTool = Tool.make("velo_config_changes", {
  ...shared,
  description:
    "List 30 days of Velo config changes (action list), or undo a changeId (action revert). Undo refuses to overwrite newer config.",
  parameters: Schema.Union([
    Schema.Struct({ action: Schema.Literal("list") }),
    Schema.Struct({ action: Schema.Literal("revert"), ...MtalkConfigRevertInput.fields }),
  ]),
  success: Schema.Union([MtalkConfigChangesResult, MtalkConfigUpdateResult]),
});
const docsTool = Tool.make("velo_docs_search", {
  ...shared,
  description:
    "Search Velo's bundled guides (Settings chat, remote access, keybindings, project settings, and secrets). No network calls or telemetry.",
  parameters: MtalkDocsSearchInput,
  success: MtalkDocsSearchResult,
}).annotate(Tool.Readonly, true);
export const AppToolkit = Toolkit.make(
  readTool,
  schemaTool,
  updateTool,
  changesTool,
  docsTool,
  McpToolAccess.legacyAlias(readTool),
  McpToolAccess.legacyAlias(schemaTool),
  McpToolAccess.legacyAlias(updateTool),
  McpToolAccess.legacyAlias(changesTool),
  McpToolAccess.legacyAlias(docsTool),
);
const failure = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
const service = Effect.serviceOption(MtalkConfigService).pipe(
  Effect.flatMap(
    Option.match({
      onNone: () =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Velo config service is unavailable.",
          }),
        ),
      onSome: Effect.succeed,
    }),
  ),
);
const isMtalkConfigError = Schema.is(MtalkConfigError);
const buildCaller = Effect.fn("MtalkConfigService.mcpCaller")(function* (
  check?: Effect.Effect<
    Effect.Success<ReturnType<typeof loadCaller>>,
    OrchestratorMcpFailure,
    Invocation.McpInvocationContext | ThreadManagement.ThreadManagementService
  >,
) {
  const loaded = check === undefined ? yield* loadCaller() : yield* check;
  yield* assertLiveCaller(loaded);
  const linked = callerLinkOrigin(loaded) !== undefined || loaded.scope.client?.linked === true;
  const secretRequests = yield* Effect.serviceOption(SecretRequests.SecretRequests);
  const projectId = loaded.caller?.projectId;
  const resolveSecretRefs =
    Option.isSome(secretRequests) && projectId !== undefined
      ? (refs: ReadonlyArray<SecretRef>) =>
          secretRequests.value
            .consumeMany({ refs, projectId })
            .pipe(
              Effect.mapError(
                (error) => new MtalkConfigError({ code: "invalid", message: error.message }),
              ),
            )
      : undefined;
  const ctx = yield* Effect.context<
    Invocation.McpInvocationContext | ThreadManagement.ThreadManagementService
  >();
  const verifyAccess =
    check === undefined
      ? undefined
      : check.pipe(
          Effect.provide(ctx),
          Effect.flatMap((fresh) => {
            if (callerLinkOrigin(fresh) !== undefined || fresh.scope.client?.linked === true) {
              return Effect.fail(
                new MtalkConfigError({
                  code: "forbidden",
                  message:
                    "Linked callers may read only. Open Your Velo App on the Mac you want to change.",
                }),
              );
            }
            return Effect.void;
          }),
          Effect.mapError((error) =>
            isMtalkConfigError(error)
              ? error
              : new MtalkConfigError({ code: "forbidden", message: error.message }),
          ),
        );
  return {
    actor: loaded.scope.thread?.threadId ?? "outside-client",
    live: loaded.caller !== undefined,
    runtimeMode:
      loaded.scope.runtimeModeCeiling === "approval-required"
        ? "approval-required"
        : loaded.limits.runtimeMode,
    interactionMode: loaded.limits.interactionMode,
    linked,
    ...(resolveSecretRefs === undefined ? {} : { resolveSecretRefs }),
    ...(verifyAccess === undefined ? {} : { verifyAccess }),
  } satisfies ConfigCaller;
});
export const handlersLayer = McpToolAccess.toLayer(AppToolkit, {
  velo_config_read: McpToolAccess.reads((input) =>
    Effect.flatMap(service, (s) => s.read(input)).pipe(Effect.mapError(failure)),
  ),
  velo_config_schema: McpToolAccess.reads((input) =>
    Effect.flatMap(service, (s) => s.schema(input.scope, input.path)).pipe(
      Effect.mapError(failure),
    ),
  ),
  velo_docs_search: McpToolAccess.reads((input) =>
    Effect.flatMap(service, (s) => s.docsSearch(input.query)),
  ),
  velo_config_update: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const s = yield* service;
      const who = yield* buildCaller(check);
      if (input.action === "update")
        return yield* s.update(input, who).pipe(Effect.mapError(failure));
      return yield* s.confirm({ pendingId: input.pendingId }, who).pipe(Effect.mapError(failure));
    }),
  ),
  velo_config_changes: McpToolAccess.either(
    (input) => input.action === "list",
    McpToolAccess.reads(() =>
      Effect.flatMap(service, (s) => s.changes({ includeTokens: false })).pipe(
        Effect.mapError(failure),
      ),
    ),
    McpToolAccess.writesEnvironment((input, check) =>
      Effect.gen(function* () {
        if (input.action !== "revert") {
          return yield* failure({ message: "Expected revert action." });
        }
        const s = yield* service;
        return yield* s
          .revert(input.changeId, yield* buildCaller(check))
          .pipe(Effect.mapError(failure));
      }),
    ),
  ),
});
