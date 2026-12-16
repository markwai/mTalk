// oxlint-disable-next-line effecttsgo/node-builtin-import -- Fresh commandId UUID on clone completion.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Shared synchronous usable-checkout check.
import * as NodeFS from "node:fs";
import {
  CommandId,
  OrchestrationDispatchCommandError,
  SourceControlProviderKind,
  SourceControlRepositoryError,
  type ProjectCloneStartInput,
  type RepositoryIdentity,
} from "@t3tools/contracts";
import { withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";

function sameRepository(identity: RepositoryIdentity, requestedRemoteUrl: string): boolean {
  const requestedClean = withoutRemoteUrlCredentials(requestedRemoteUrl).trim();
  const existingUrl = withoutRemoteUrlCredentials(
    identity.origin?.remoteUrl ?? identity.locator.remoteUrl,
  ).trim();
  if (requestedClean.length === 0 || existingUrl.length === 0) return false;
  const requestedKey = sourceControlDefinitions.repositoryKeyFromRemote(requestedClean);
  const existingKey = identity.origin?.canonicalKey ?? identity.canonicalKey;
  return (
    existingKey === requestedKey ||
    normalizeGitRemoteUrl(existingUrl) === normalizeGitRemoteUrl(requestedClean)
  );
}

/**
 * Requires `.git` plus at least one working-tree entry, excluding bare repos and
 * clones killed before checkout (which leave only `.git/`).
 */
export function hasUsableCheckoutSync(workspaceRoot: string): boolean {
  try {
    const entries = NodeFS.readdirSync(workspaceRoot);
    return entries.includes(".git") && entries.length > 1;
  } catch {
    return false;
  }
}

export const makeStart = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectCloneTracker = yield* ProjectCloneTracker.ProjectCloneTracker;
  const projectService = yield* ProjectService.ProjectService;
  const repositoryIdentityResolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const projectEnrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;

  const platform = yield* HostProcess.Platform;

  const refreshGitStatus = (cwd: string) =>
    vcsStatusBroadcaster
      .refreshStatus(cwd)
      .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid);

  const canonicalFsPath = (targetPath: string) =>
    fileSystem.realPath(targetPath).pipe(
      Effect.orElseSucceed(() => path.resolve(targetPath)),
      Effect.map((resolved) => (platform === "win32" ? resolved.toLowerCase() : resolved)),
    );

  // Requires `.git` plus at least one working-tree entry, excluding bare repos and
  // clones killed before checkout (which leave only `.git/`).
  const hasUsableCheckout = Effect.fn("ProjectCloneStart.hasUsableCheckout")(function* (
    workspaceRoot: string,
  ) {
    const entries = yield* fileSystem
      .readDirectory(workspaceRoot, { recursive: false })
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    return entries.includes(".git") && entries.length > 1;
  });

  return Effect.fn("ProjectCloneStart.start")((input: ProjectCloneStartInput) =>
    projectCloneTracker.start(input, {
      createProject: (project) =>
        projectService
          .create({
            commandId: CommandId.make(`project-clone-create:${project.projectId}`),
            projectId: project.projectId,
            title: project.title,
            workspaceRoot: project.workspaceRoot,
            createWorkspaceRootIfMissing: true,
          })
          .pipe(
            Effect.asVoid,
            Effect.mapError((cause) =>
              cause._tag === "ProjectConflictError"
                ? cause
                : new OrchestrationDispatchCommandError({
                    message: "Failed to create clone project.",
                    cause,
                  }),
            ),
          ),
      onCloned: (clone) =>
        projectService.getById(clone.projectId).pipe(
          Effect.flatMap((found) =>
            Option.isSome(found) && found.value.archivedAt !== null
              ? projectService
                  .update({
                    commandId: CommandId.make(
                      `project-clone-unarchive:${clone.projectId}:${NodeCrypto.randomUUID()}`,
                    ),
                    projectId: clone.projectId,
                    archived: false,
                  })
                  .pipe(Effect.asVoid)
              : Effect.void,
          ),
          Effect.andThen(projectService.finishClone(clone)),
          Effect.flatMap((project) => refreshGitStatus(project.workspaceRoot)),
          Effect.ignoreCause({ log: true }),
        ),
      ...(input.reuseExistingCheckout === true
        ? {
            reuseExistingCheckout: Effect.fn("ProjectCloneStart.reuseExistingCheckout")(
              function* (existing) {
                if (!(yield* hasUsableCheckout(existing.workspaceRoot))) return null;
                const identity = yield* repositoryIdentityResolver
                  .resolve(existing.workspaceRoot, { refresh: true })
                  .pipe(
                    Effect.mapError(
                      (error) =>
                        new SourceControlRepositoryError({
                          operation: "cloneRepository",
                          provider:
                            existing.repository?.provider ??
                            input.provider ??
                            SourceControlProviderKind.make("unknown"),
                          detail: `${existing.workspaceRoot}: ${error.message} Try again.`,
                        }),
                    ),
                  );
                if (identity === null || !identity.rootPath) return null;
                const [resolvedRoot, resolvedDestination] = yield* Effect.all([
                  canonicalFsPath(identity.rootPath),
                  canonicalFsPath(existing.workspaceRoot),
                ]);
                if (resolvedRoot !== resolvedDestination) return null;
                if (!sameRepository(identity, existing.cloneUrl)) {
                  return yield* new SourceControlRepositoryError({
                    operation: "cloneRepository",
                    provider:
                      existing.repository?.provider ??
                      input.provider ??
                      SourceControlProviderKind.make("unknown"),
                    detail: `${existing.workspaceRoot} already contains a different repository. Move it or change the clone folder in Settings.`,
                  });
                }
                const linked = yield* projectService
                  .create({
                    commandId: CommandId.make(`project-clone-create:${existing.projectId}`),
                    projectId: existing.projectId,
                    title: existing.title,
                    workspaceRoot: existing.workspaceRoot,
                    createWorkspaceRootIfMissing: false,
                  })
                  .pipe(
                    Effect.map((project) => ({
                      projectId: project.id,
                      cwd: project.workspaceRoot,
                    })),
                    Effect.catchTags({
                      ProjectConflictError: (conflict) =>
                        projectService.getById(conflict.conflictingProjectId).pipe(
                          Effect.flatMap((found) =>
                            Option.isSome(found) && found.value.archivedAt !== null
                              ? projectService
                                  .update({
                                    commandId: CommandId.make(
                                      `project-clone-unarchive:${existing.projectId}`,
                                    ),
                                    projectId: conflict.conflictingProjectId,
                                    archived: false,
                                  })
                                  .pipe(Effect.asVoid)
                              : Effect.void,
                          ),
                          Effect.as({
                            projectId: conflict.conflictingProjectId,
                            cwd: conflict.workspaceRoot,
                          }),
                        ),
                    }),
                    Effect.mapError(
                      (cause) =>
                        new OrchestrationDispatchCommandError({
                          message: "Failed to create clone project.",
                          cause,
                        }),
                    ),
                  );
                yield* projectEnrichment
                  .invalidate([linked.cwd])
                  .pipe(
                    Effect.andThen(projectEnrichment.request(linked.cwd)),
                    Effect.andThen(refreshGitStatus(linked.cwd)),
                    Effect.ignoreCause({ log: true }),
                  );
                return {
                  projectId: linked.projectId,
                  cwd: linked.cwd,
                  remoteUrl: existing.remoteUrl,
                  repository: existing.repository,
                  existingCheckout: true,
                };
              },
            ),
          }
        : {}),
    }),
  );
});
