import {
  EnvironmentId,
  FleetEnsureRepoResult,
  FleetListReposResult,
  FleetPreviewCloneResult,
  FleetSearchResult,
  NonNegativeInt,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { cloneUrlProtocol, withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as FleetService from "./FleetService.ts";

const sharedDeps = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
];

const requireFleetService = Effect.serviceOption(FleetService.FleetService).pipe(
  Effect.flatMap(
    Option.match({
      onNone: () =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Velo fleet service is not running on this server.",
          }),
        ),
      onSome: Effect.succeed,
    }),
  ),
);

const FleetSearchTool = Tool.make("velo_fleet_search", {
  description:
    "Search threads across this Mac and mirrored linked Macs (titles, user/assistant messages, tool-call commands/paths, settled and archived threads). Returns snippet, machine label, reachable status, and lastSyncedAt even when a peer Mac is asleep.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    query: TrimmedNonEmptyString,
    limit: Schema.optionalKey(NonNegativeInt),
    targetEnvironmentId: Schema.optionalKey(EnvironmentId),
    includeArchived: Schema.optionalKey(Schema.Boolean),
    includeLocal: Schema.optionalKey(Schema.Boolean),
  }),
  success: FleetSearchResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: sharedDeps,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const FleetReposTool = Tool.make("velo_fleet_repos", {
  description:
    "List the Fleet Repo Catalog and known machines (label, reachable, lastSyncedAt). Keys are owner/repo for GitHub and host/owner/repo for other forges. presentOn lists each registered checkout, including multiple on one machine; offline presence is last known, not live.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
  }),
  success: FleetListReposResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: sharedDeps,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const FleetEnsureRepoTool = Tool.make("velo_fleet_ensure_repo", {
  description:
    "Ensure a repository is registered on this machine or a linked machine via environmentId. If missing, start the same tracked clone as the UI, with progress, thread guard, cancel and retry. Waits for completion by default; wait:false returns cloning with projectId for tracking. Uses an explicit destination, repo/catalog overrides, then the machine's Add project base directory. A linked caller needs full access, as for t3_project_create.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    repository: TrimmedNonEmptyString,
    wait: Schema.optionalKey(Schema.Boolean),
    remoteUrl: Schema.optionalKey(TrimmedNonEmptyString),
    destinationPath: Schema.optionalKey(TrimmedNonEmptyString),
    title: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  success: FleetEnsureRepoResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: sharedDeps,
}).annotate(Tool.Destructive, true);

const HandoffPreviewCloneTool = Tool.make("mtalk_handoff_preview_clone", {
  description:
    "Preview the clone destination and archived checkout status for a repository during thread handoff.",
  parameters: Schema.Struct({
    repository: TrimmedNonEmptyString,
    remoteUrl: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  success: FleetPreviewCloneResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: sharedDeps,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

const HandoffEnsureRepoTool = Tool.make("mtalk_handoff_ensure_repo", {
  description:
    "Ensure a repository is present (starting a non-blocking tracked clone or restoring an archived checkout) during user-authorized thread handoff over a full-access link.",
  parameters: Schema.Struct({
    repository: TrimmedNonEmptyString,
    remoteUrl: TrimmedNonEmptyString,
    title: Schema.optionalKey(TrimmedNonEmptyString),
    poll: Schema.optionalKey(Schema.Boolean),
  }),
  success: FleetEnsureRepoResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: sharedDeps,
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

export function isSafeHandoffCloneUrl(rawUrl: string): boolean {
  const cleaned = withoutRemoteUrlCredentials(rawUrl).trim();
  if (cleaned.length === 0 || /^[a-z][a-z0-9+.-]*::/i.test(cleaned)) return false;
  if (/^https:\/\//i.test(cleaned)) return cloneUrlProtocol(cleaned) === "https";
  if (/^http:\/\//i.test(cleaned)) {
    const parsed = URL.parse(cleaned);
    return parsed !== null && isLocalLoopbackHost(parsed.hostname);
  }
  if (/^ssh:\/\//i.test(cleaned)) return cloneUrlProtocol(cleaned) === "ssh";
  return /^[^-@/\s][^@/\s]*@(?:\[[^\]@/\s]+\]|[^-:/\s[\]][^:/\s[\]]*):(?!\/\/).+$/.test(cleaned);
}

export const FleetToolkit = Toolkit.make(
  FleetSearchTool,
  FleetReposTool,
  FleetEnsureRepoTool,
  HandoffPreviewCloneTool,
  HandoffEnsureRepoTool,
  McpToolAccess.legacyAlias(FleetSearchTool),
  McpToolAccess.legacyAlias(FleetReposTool),
  McpToolAccess.legacyAlias(FleetEnsureRepoTool),
);

export const handlersLayer = McpToolAccess.toLayer(FleetToolkit, {
  velo_fleet_search: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const fleet = yield* requireFleetService;
      return yield* fleet
        .search({
          query: input.query,
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          ...(input.targetEnvironmentId !== undefined
            ? { environmentId: input.targetEnvironmentId }
            : {}),
          ...(input.includeArchived !== undefined
            ? { includeArchived: input.includeArchived }
            : {}),
          ...(input.includeLocal !== undefined ? { includeLocal: input.includeLocal } : {}),
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: err.message }),
          ),
        );
    }),
  ),
  velo_fleet_repos: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const fleet = yield* requireFleetService;
      return yield* fleet
        .listRepos()
        .pipe(
          Effect.mapError(
            (err) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: err.message }),
          ),
        );
    }),
  ),
  velo_fleet_ensure_repo: McpToolAccess.writesEnvironment(
    (input, check) =>
      Effect.gen(function* () {
        yield* check;
        const fleet = yield* requireFleetService;
        return yield* fleet
          .ensureRepo({
            repository: input.repository,
            ...(input.wait !== undefined ? { wait: input.wait } : {}),
            ...(input.remoteUrl !== undefined ? { remoteUrl: input.remoteUrl } : {}),
            ...(input.destinationPath !== undefined
              ? { destinationPath: input.destinationPath }
              : {}),
            ...(input.title !== undefined ? { title: input.title } : {}),
          })
          .pipe(
            Effect.mapError(
              (err) =>
                new OrchestratorMcpFailure({ code: "orchestration_error", message: err.message }),
            ),
          );
      }),
    { linkedCallers: "allowed" },
  ),
  mtalk_handoff_preview_clone: McpToolAccess.readsLinked((input) =>
    Effect.gen(function* () {
      const fleet = yield* requireFleetService;
      return yield* fleet
        .previewCloneDestination({
          repository: input.repository,
          ...(input.remoteUrl !== undefined ? { remoteUrl: input.remoteUrl } : {}),
        })
        .pipe(
          Effect.mapError(
            (err) => new OrchestratorMcpFailure({ code: "invalid_request", message: err.message }),
          ),
        );
    }),
  ),
  mtalk_handoff_ensure_repo: McpToolAccess.writesLinkedFullAccess((input) =>
    Effect.gen(function* () {
      const sanitizedUrl = withoutRemoteUrlCredentials(input.remoteUrl).trim();
      if (!isSafeHandoffCloneUrl(sanitizedUrl)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Auto-clone requires an https or ssh remote URL.",
        });
      }
      const fleet = yield* requireFleetService;
      return yield* fleet
        .ensureRepo({
          repository: input.repository,
          remoteUrl: sanitizedUrl,
          wait: false,
          ...(input.poll === true ? { poll: true } : {}),
          ...(input.title !== undefined ? { title: input.title } : {}),
        })
        .pipe(
          Effect.mapError(
            (err) => new OrchestratorMcpFailure({ code: "invalid_request", message: err.message }),
          ),
        );
    }),
  ),
});
