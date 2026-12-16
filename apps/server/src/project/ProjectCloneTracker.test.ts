import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  type ProjectCloneSnapshot,
  ProjectId,
  type RepositoryIdentity,
  type SourceControlCloneProtocol,
  SourceControlProviderKind,
  SourceControlRepositoryError,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as ProjectCloneStart from "./ProjectCloneStart.ts";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectService from "./ProjectService.ts";
import { ProjectConflictError } from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const projectId = ProjectId.make("project-1");
const startInput = {
  projectId,
  title: "t3code",
  createdAt: "2026-01-01T00:00:00.000Z",
  remoteUrl: "git@github.com:octocat/t3code.git",
  destinationPath: "/workspace/t3code",
};

function makeRepositoryService(
  overrides: Partial<SourceControlRepositoryService.SourceControlRepositoryService["Service"]> = {},
) {
  return Layer.succeed(
    SourceControlRepositoryService.SourceControlRepositoryService,
    SourceControlRepositoryService.SourceControlRepositoryService.of({
      lookupRepository: () => Effect.die("unused in ProjectCloneTracker tests"),
      prepareClone: (input) =>
        Effect.succeed({
          destinationPath: input.destinationPath,
          remoteUrl: input.remoteUrl ?? "",
          cloneUrl: input.remoteUrl ?? "",
          repository: null,
        }),
      cloneRepository: (input) =>
        Effect.succeed({
          cwd: input.destinationPath,
          remoteUrl: input.remoteUrl ?? "",
          repository: null,
        }),
      discardClone: () => Effect.void,
      publishRepository: () => Effect.die("unused in ProjectCloneTracker tests"),
      publishHost: () => Effect.die("unused in ProjectCloneTracker tests"),
      ...overrides,
    }),
  );
}

function makeHarness(options?: {
  readonly prepare?: SourceControlRepositoryService.SourceControlRepositoryService["Service"]["prepareClone"];
  readonly clone?: SourceControlRepositoryService.SourceControlRepositoryService["Service"]["cloneRepository"];
}) {
  const created: Array<{ projectId: ProjectId; workspaceRoot: string }> = [];
  const cloned: Array<ProjectId> = [];
  const discarded: Array<string> = [];
  const hooks: ProjectCloneTracker.ProjectCloneHooks = {
    createProject: (input) =>
      Effect.sync(() => {
        created.push({ projectId: input.projectId, workspaceRoot: input.workspaceRoot });
      }),
    onCloned: (input) => Effect.sync(() => void cloned.push(input.projectId)),
  };
  const layer = ProjectCloneTracker.layer.pipe(
    Layer.provide(
      makeRepositoryService({
        ...(options?.prepare === undefined ? {} : { prepareClone: options.prepare }),
        ...(options?.clone === undefined ? {} : { cloneRepository: options.clone }),
        discardClone: (destination) => Effect.sync(() => void discarded.push(destination)),
      }),
    ),
  );
  return { layer, hooks, created, cloned, discarded };
}

const awaitPhase = (
  tracker: ProjectCloneTracker.ProjectCloneTracker["Service"],
  id: ProjectId,
  phase: ProjectCloneSnapshot["phase"],
) =>
  tracker.stream.pipe(
    Stream.map((clones) => clones.find((clone) => clone.projectId === id)),
    Stream.filter((clone): clone is ProjectCloneSnapshot => clone?.phase === phase),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const hangingClone = () => {
  const started = Deferred.makeUnsafe<void>();
  return {
    started,
    clone: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
  };
};

describe("ProjectCloneTracker", () => {
  it.effect("creates the project first and reports the clone through the stream", () => {
    const progressed = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const harness = makeHarness({
      clone: (input, options) =>
        Effect.gen(function* () {
          yield* (
            options?.onProgress?.({ stage: "receiving", percent: 40, detail: "1 MiB" }) ??
            Effect.void
          );
          yield* Deferred.succeed(progressed, undefined);
          yield* Deferred.await(release);
          return { cwd: input.destinationPath, remoteUrl: input.remoteUrl ?? "", repository: null };
        }),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const collected = yield* tracker.stream.pipe(
        Stream.takeUntil((clones) => clones[0]?.phase === "done"),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );

      const result = yield* tracker.start(startInput, harness.hooks);
      expect(result.cwd).toBe("/workspace/t3code");
      expect(harness.created).toEqual([{ projectId, workspaceRoot: "/workspace/t3code" }]);

      yield* Deferred.await(progressed);
      const running = yield* tracker.get(projectId);
      expect(running).toMatchObject({ phase: "running", stage: "receiving", percent: 40 });

      yield* Deferred.succeed(release, undefined);
      const lists = yield* Fiber.join(collected);
      const final = lists.at(-1)?.[0];
      expect(final).toMatchObject({ phase: "done", percent: 100 });
      expect(harness.cloned).toEqual([projectId]);

      yield* TestClock.adjust("31 seconds");
      expect(yield* tracker.get(projectId)).toBeNull();
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("keeps a failed clone with git's own explanation and retries it", () => {
    const protocols: Array<SourceControlCloneProtocol | undefined> = [];
    const harness = makeHarness({
      clone: (input) =>
        Effect.suspend(() => {
          protocols.push(input.protocol);
          return protocols.length === 1
            ? Effect.fail(
                new SourceControlRepositoryError({
                  operation: "cloneRepository",
                  provider: SourceControlProviderKind.make("unknown"),
                  detail: "fatal: repository not found",
                }),
              )
            : Effect.succeed({
                cwd: input.destinationPath,
                remoteUrl: input.remoteUrl ?? "",
                repository: null,
              });
        }),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start({ ...startInput, protocol: "ssh" }, harness.hooks);
      const failed = yield* awaitPhase(tracker, projectId, "failed");
      expect(failed).toMatchObject({ phase: "failed", error: "fatal: repository not found" });

      expect(yield* tracker.retry(projectId)).toBe(true);
      expect(harness.discarded).toEqual(["/workspace/t3code"]);
      expect((yield* awaitPhase(tracker, projectId, "done")).phase).toBe("done");
      expect(protocols).toEqual(["ssh", "ssh"]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("clamps a long failure without splitting an emoji", () => {
    const detail = `${"a".repeat(997)}👍🏽b`;
    const harness = makeHarness({
      clone: () =>
        Effect.fail(
          new SourceControlRepositoryError({
            operation: "cloneRepository",
            provider: SourceControlProviderKind.make("unknown"),
            detail,
          }),
        ),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      expect((yield* awaitPhase(tracker, projectId, "failed")).error).toBe(`${"a".repeat(997)}…`);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("cancel interrupts the clone and removes the partial checkout", () => {
    const hanging = hangingClone();
    const harness = makeHarness({ clone: hanging.clone });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Deferred.await(hanging.started);

      expect(yield* tracker.cancel(projectId)).toBe(true);
      expect((yield* tracker.get(projectId))?.phase).toBe("cancelled");
      expect(harness.discarded).toEqual(["/workspace/t3code"]);
      expect(yield* tracker.cancel(projectId)).toBe(false);
      expect(yield* tracker.retry(projectId)).toBe(true);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("reports done only after the project settles, and a late cancel keeps it", () => {
    const settling = Deferred.makeUnsafe<void>();
    const settled = Deferred.makeUnsafe<void>();
    const subdirectories: Array<string | null> = [];
    const harness = makeHarness();
    const hooks: ProjectCloneTracker.ProjectCloneHooks = {
      ...harness.hooks,
      onCloned: (input) =>
        Effect.gen(function* () {
          subdirectories.push(input.subdirectory);
          yield* Deferred.succeed(settling, undefined);
          yield* Deferred.await(settled);
        }),
    };
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start({ ...startInput, subdirectory: "apps/web" }, hooks);
      yield* Deferred.await(settling);
      expect(subdirectories).toEqual(["apps/web"]);
      expect((yield* tracker.get(projectId))?.phase).toBe("running");

      const cancelled = yield* tracker
        .cancel(projectId)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(settled, undefined);
      expect(yield* Fiber.join(cancelled)).toBe(true);
      expect((yield* tracker.get(projectId))?.phase).toBe("done");
      expect(harness.discarded).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("hands git the credential-bearing URL while snapshots carry the redacted one", () => {
    const cloneUrls: Array<string> = [];
    const harness = makeHarness({
      prepare: (input) =>
        Effect.succeed({
          destinationPath: input.destinationPath,
          remoteUrl: "https://github.com/octocat/t3code.git",
          cloneUrl: "https://user:s3cret@github.com/octocat/t3code.git",
          repository: null,
        }),
      clone: (input) =>
        Effect.sync(() => {
          cloneUrls.push(input.remoteUrl ?? "");
          return { cwd: input.destinationPath, remoteUrl: "", repository: null };
        }),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const result = yield* tracker.start(startInput, harness.hooks);
      yield* awaitPhase(tracker, projectId, "done");
      expect(result.remoteUrl).toBe("https://github.com/octocat/t3code.git");
      expect(cloneUrls).toEqual(["https://user:s3cret@github.com/octocat/t3code.git"]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("discard forgets a project's clone when the project is deleted", () => {
    const hanging = hangingClone();
    const harness = makeHarness({ clone: hanging.clone });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Deferred.await(hanging.started);
      yield* tracker.discard(projectId);
      expect(yield* tracker.get(projectId)).toBeNull();
      expect(harness.discarded).toEqual(["/workspace/t3code"]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("a fresh clone into a failed clone's destination supersedes it", () => {
    let attempts = 0;
    const harness = makeHarness({
      clone: (input) =>
        Effect.suspend(() =>
          ++attempts === 1
            ? Effect.fail(
                new SourceControlRepositoryError({
                  operation: "cloneRepository",
                  provider: SourceControlProviderKind.make("unknown"),
                  detail: "fatal: repository not found",
                }),
              )
            : Effect.succeed({
                cwd: input.destinationPath,
                remoteUrl: input.remoteUrl ?? "",
                repository: null,
              }),
        ),
    });
    // The failed clone's project still owns the destination.
    const conflictingHooks: ProjectCloneTracker.ProjectCloneHooks = {
      ...harness.hooks,
      createProject: (input) =>
        Effect.fail(
          new ProjectConflictError({
            projectId: input.projectId,
            workspaceRoot: input.workspaceRoot,
            conflictingProjectId: projectId,
          }),
        ),
    };
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      expect((yield* awaitPhase(tracker, projectId, "failed")).phase).toBe("failed");

      const second = ProjectId.make("project-2");
      const result = yield* tracker.start({ ...startInput, projectId: second }, conflictingHooks);
      expect(result.projectId).toBe(projectId);
      expect((yield* awaitPhase(tracker, projectId, "done")).phase).toBe("done");
      expect(yield* tracker.get(second)).toBeNull();
      expect(harness.cloned).toEqual([projectId]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("refuses a second clone into a destination that is still cloning", () => {
    const hanging = hangingClone();
    const harness = makeHarness({ clone: hanging.clone });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Deferred.await(hanging.started);
      const error = yield* Effect.flip(
        tracker.start({ ...startInput, projectId: ProjectId.make("project-2") }, harness.hooks),
      );
      expect(error.message).toContain("already in progress");
      expect((yield* tracker.get(projectId))?.phase).toBe("running");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("does not create a project when the clone cannot be prepared", () => {
    const harness = makeHarness({
      prepare: () =>
        Effect.fail(
          new SourceControlRepositoryError({
            operation: "cloneRepository",
            provider: SourceControlProviderKind.make("unknown"),
            detail: "Destination path already exists and is not empty.",
          }),
        ),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const error = yield* Effect.flip(tracker.start(startInput, harness.hooks));
      expect(error.message).toBe("Destination path already exists and is not empty.");
      expect(harness.created).toEqual([]);
      expect(yield* tracker.get(projectId)).toBeNull();
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("refuses to reuse a non-empty destination while a clone into it is running", () => {
    let reuseCalls = 0;
    const hanging = hangingClone();
    const harness = makeHarness();
    const layer = ProjectCloneTracker.layer.pipe(
      Layer.provide(
        makeRepositoryService({
          prepareClone: (input, options) =>
            Effect.succeed({
              destinationPath: input.destinationPath,
              remoteUrl: input.remoteUrl ?? "",
              cloneUrl: input.remoteUrl ?? "",
              repository: null,
              ...(options?.allowNonEmptyDestination && reuseCalls === 0
                ? { destinationNonEmpty: false }
                : { destinationNonEmpty: true }),
            }),
          cloneRepository: hanging.clone,
        }),
      ),
    );
    const hooksWithReuse: ProjectCloneTracker.ProjectCloneHooks = {
      ...harness.hooks,
      reuseExistingCheckout: (input) => {
        reuseCalls += 1;
        return Effect.succeed({
          projectId: input.projectId,
          cwd: input.workspaceRoot,
          remoteUrl: input.remoteUrl,
          repository: input.repository,
          existingCheckout: true,
        });
      },
    };
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, hooksWithReuse);
      yield* Deferred.await(hanging.started);
      reuseCalls = 1;
      const error = yield* Effect.flip(
        tracker.start({ ...startInput, projectId: ProjectId.make("project-2") }, hooksWithReuse),
      );
      expect(error.message).toBe("A clone into this destination is already in progress.");
      expect(reuseCalls).toBe(1);
    }).pipe(Effect.provide(layer));
  });
  it.effect("refuses to reuse a non-empty destination left by a failed clone", () => {
    let attempts = 0;
    let reuseCalls = 0;
    const harness = makeHarness();
    const layer = ProjectCloneTracker.layer.pipe(
      Layer.provide(
        makeRepositoryService({
          prepareClone: (input, options) => {
            attempts += 1;
            return Effect.succeed({
              destinationPath: input.destinationPath,
              remoteUrl: input.remoteUrl ?? "",
              cloneUrl: input.remoteUrl ?? "",
              repository: null,
              ...(options?.allowNonEmptyDestination && attempts > 1
                ? { destinationNonEmpty: true }
                : {}),
            });
          },
          cloneRepository: () =>
            Effect.fail(
              new SourceControlRepositoryError({
                operation: "cloneRepository",
                provider: SourceControlProviderKind.make("unknown"),
                detail: "fatal: early EOF",
              }),
            ),
        }),
      ),
    );
    const hooksWithReuse: ProjectCloneTracker.ProjectCloneHooks = {
      ...harness.hooks,
      reuseExistingCheckout: (input) => {
        reuseCalls += 1;
        return Effect.succeed({
          projectId: input.projectId,
          cwd: input.workspaceRoot,
          remoteUrl: input.remoteUrl,
          repository: input.repository,
          existingCheckout: true,
        });
      },
    };
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, hooksWithReuse);
      expect((yield* awaitPhase(tracker, projectId, "failed")).phase).toBe("failed");

      const error = yield* Effect.flip(
        tracker.start({ ...startInput, projectId: ProjectId.make("project-2") }, hooksWithReuse),
      );
      expect(error.message).toBe("Destination path already exists and is not empty.");
      expect(reuseCalls).toBe(0);
    }).pipe(Effect.provide(layer));
  });
});

const unusedProjectService: ProjectService.ProjectService["Service"] = {
  create: () => Effect.die("unused in ProjectCloneStart tests"),
  bootstrap: () => Effect.die("unused in ProjectCloneStart tests"),
  update: () => Effect.die("unused in ProjectCloneStart tests"),
  finishClone: () => Effect.die("unused in ProjectCloneStart tests"),
  delete: () => Effect.die("unused in ProjectCloneStart tests"),
  getById: () => Effect.succeedNone,
  getByWorkspaceRoot: () => Effect.succeedNone,
  workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
  snapshot: Effect.die("unused in ProjectCloneStart tests"),
  listPage: () => Effect.die("unused in ProjectCloneStart tests"),
  getShell: () => Effect.succeedNone,
  listShells: () => Effect.succeed([]),
  topologyRevision: Effect.succeed(0),
};

describe("ProjectCloneStart existing checkout reuse", () => {
  function makeStartHarness(options: {
    readonly identity: RepositoryIdentity | null;
    readonly destinationNonEmpty?: boolean;
    readonly existingProject?: {
      readonly id: ProjectId;
      readonly workspaceRoot: string;
      readonly archivedAt: string | null;
    };
  }) {
    const created: Array<{
      readonly projectId: ProjectId;
      readonly workspaceRoot: string;
      readonly createWorkspaceRootIfMissing?: boolean;
    }> = [];
    const unarchived: Array<ProjectId> = [];
    const unarchiveCommandIds: Array<string> = [];
    const cloned: Array<string> = [];
    const destinationNonEmpty = options.destinationNonEmpty ?? true;
    const trackerLayer = ProjectCloneTracker.layer.pipe(
      Layer.provide(
        makeRepositoryService({
          prepareClone: (input, prepareOptions) =>
            !destinationNonEmpty || prepareOptions?.allowNonEmptyDestination
              ? Effect.succeed({
                  destinationPath: input.destinationPath,
                  remoteUrl: input.remoteUrl ?? "",
                  cloneUrl: input.remoteUrl ?? "",
                  repository: null,
                  destinationNonEmpty,
                })
              : Effect.fail(
                  new SourceControlRepositoryError({
                    operation: "cloneRepository",
                    provider: SourceControlProviderKind.make("unknown"),
                    detail: "Destination path already exists and is not empty.",
                  }),
                ),
          cloneRepository: (input) => {
            cloned.push(input.destinationPath);
            return Effect.succeed({
              cwd: input.destinationPath,
              remoteUrl: input.remoteUrl ?? "",
              repository: null,
            });
          },
          discardClone: () => Effect.void,
        }),
      ),
    );
    const mockProject = (overrides: {
      readonly id: ProjectId;
      readonly title: string;
      readonly workspaceRoot: string;
      readonly archivedAt: string | null;
    }) => ({
      ...overrides,
      repositoryIdentity: options.identity,
      faviconPath: null,
      defaultModelSelection: null,
      scripts: [],
      trackedFolders: [],
      pinnedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      deletedAt: null,
    });
    const layer = Layer.mergeAll(
      NodeServices.layer,
      trackerLayer,
      Layer.succeed(
        ProjectService.ProjectService,
        ProjectService.ProjectService.of({
          ...unusedProjectService,
          create: (input) => {
            created.push({
              projectId: input.projectId,
              workspaceRoot: input.workspaceRoot,
              ...(input.createWorkspaceRootIfMissing === undefined
                ? {}
                : { createWorkspaceRootIfMissing: input.createWorkspaceRootIfMissing }),
            });
            if (options.existingProject) {
              return Effect.fail(
                new ProjectConflictError({
                  projectId: input.projectId,
                  workspaceRoot: options.existingProject.workspaceRoot,
                  conflictingProjectId: options.existingProject.id,
                }),
              );
            }
            return Effect.succeed(
              mockProject({
                id: input.projectId,
                title: input.title,
                workspaceRoot: input.workspaceRoot,
                archivedAt: null,
              }),
            );
          },
          getById: (id) =>
            Effect.succeed(
              options.existingProject && options.existingProject.id === id
                ? Option.some(
                    mockProject({
                      id,
                      title: "pkmn-sleep",
                      workspaceRoot: options.existingProject.workspaceRoot,
                      archivedAt: options.existingProject.archivedAt,
                    }),
                  )
                : Option.none(),
            ),
          update: (input) => {
            if (input.archived === false) {
              unarchived.push(input.projectId);
              unarchiveCommandIds.push(input.commandId);
            }
            return Effect.succeed(
              mockProject({
                id: input.projectId,
                title: "pkmn-sleep",
                workspaceRoot: options.existingProject?.workspaceRoot ?? "/workspace/pkmn-sleep",
                archivedAt: null,
              }),
            );
          },
        }),
      ),
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(options.identity),
      }),
      Layer.succeed(
        ProjectEnrichmentService.ProjectEnrichmentService,
        ProjectEnrichmentService.ProjectEnrichmentService.of({
          peek: () => Effect.die("unused in ProjectCloneStart tests"),
          request: () => Effect.void,
          getAvailable: () => Effect.die("unused in ProjectCloneStart tests"),
          readRepositoryIdentity: () => Effect.die("unused in ProjectCloneStart tests"),
          invalidate: () => Effect.void,
          refreshRepositoryIdentity: () => Effect.void,
          subscribeChanges: Effect.die("unused in ProjectCloneStart tests"),
        }),
      ),
      Layer.succeed(
        VcsStatusBroadcaster.VcsStatusBroadcaster,
        VcsStatusBroadcaster.VcsStatusBroadcaster.of({
          streamBranchStatus: () => Stream.die("unused in ProjectCloneStart tests"),
          refreshBranchStatus: () => Effect.die("unused in ProjectCloneStart tests"),
          streamBranchChanges: Stream.empty,
          getStatus: () => Effect.die("unused in ProjectCloneStart tests"),
          refreshLocalStatus: () => Effect.die("unused in ProjectCloneStart tests"),
          refreshAfterCheckout: () => Effect.void,
          refreshPullRequestStatus: () => Effect.succeed(null),
          streamStatus: () => Stream.die("unused in ProjectCloneStart tests"),
          refreshStatus: () =>
            Effect.succeed({
              isRepo: true,
              hasPrimaryRemote: true,
              isDefaultRef: true,
              refName: "main",
              hasWorkingTreeChanges: false,
              workingTree: { files: [], insertions: 0, deletions: 0 },
              hasUpstream: true,
              aheadCount: 0,
              behindCount: 0,
              pr: null,
            }),
        }),
      ),
    );
    return { layer, created, unarchived, unarchiveCommandIds, cloned };
  }

  it.effect("points to an existing checkout of the same repo without cloning", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-existing-checkout-" });
        yield* fs.makeDirectory(path.join(dir, ".git"), { recursive: true });
        yield* fs.writeFileString(path.join(dir, "README.md"), "# pkmn-sleep\n");

        const harness = makeStartHarness({
          identity: {
            canonicalKey: "github.com/markwai/pkmn-sleep",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@github.com:markwai/pkmn-sleep.git",
            },
            rootPath: dir,
          },
        });
        const result = yield* Effect.gen(function* () {
          const start = yield* ProjectCloneStart.makeStart;
          return yield* start({
            ...startInput,
            title: "pkmn-sleep",
            remoteUrl: "https://github.com/markwai/pkmn-sleep",
            destinationPath: dir,
            reuseExistingCheckout: true,
          });
        }).pipe(Effect.provide(harness.layer));

        expect(result).toMatchObject({
          projectId,
          cwd: dir,
          remoteUrl: "https://github.com/markwai/pkmn-sleep",
          existingCheckout: true,
        });
        expect(harness.cloned).toEqual([]);
        expect(harness.created).toEqual([
          { projectId, workspaceRoot: dir, createWorkspaceRootIfMissing: false },
        ]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps failing with not-empty when reuseExistingCheckout is omitted (old client)", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-old-client-" });
        yield* fs.makeDirectory(path.join(dir, ".git"), { recursive: true });
        yield* fs.writeFileString(path.join(dir, "README.md"), "# pkmn-sleep\n");

        const harness = makeStartHarness({
          identity: {
            canonicalKey: "github.com/markwai/pkmn-sleep",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@github.com:markwai/pkmn-sleep.git",
            },
            rootPath: dir,
          },
        });
        const error = yield* Effect.gen(function* () {
          const start = yield* ProjectCloneStart.makeStart;
          return yield* Effect.flip(
            start({
              ...startInput,
              title: "pkmn-sleep",
              remoteUrl: "https://github.com/markwai/pkmn-sleep",
              destinationPath: dir,
            }),
          );
        }).pipe(Effect.provide(harness.layer));

        expect(error.message).toBe("Destination path already exists and is not empty.");
        expect(harness.created).toEqual([]);
        expect(harness.cloned).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("accepts a worktree checkout whose .git entry is a file", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-existing-worktree-" });
        yield* fs.writeFileString(path.join(dir, ".git"), "gitdir: /some/repo/.git/worktrees/wt\n");
        yield* fs.writeFileString(path.join(dir, "README.md"), "# pkmn-sleep\n");

        const harness = makeStartHarness({
          identity: {
            canonicalKey: "github.com/markwai/pkmn-sleep",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@github.com:markwai/pkmn-sleep.git",
            },
            rootPath: dir,
          },
        });
        const result = yield* Effect.gen(function* () {
          const start = yield* ProjectCloneStart.makeStart;
          return yield* start({
            ...startInput,
            title: "pkmn-sleep",
            remoteUrl: "https://github.com/markwai/pkmn-sleep",
            destinationPath: dir,
            reuseExistingCheckout: true,
          });
        }).pipe(Effect.provide(harness.layer));

        expect(result.existingCheckout).toBe(true);
        expect(harness.cloned).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("unarchives and returns an archived project that already owns the checkout", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-existing-archived-" });
        yield* fs.makeDirectory(path.join(dir, ".git"), { recursive: true });
        yield* fs.writeFileString(path.join(dir, "README.md"), "# pkmn-sleep\n");

        const existingId = ProjectId.make("archived-project");
        const harness = makeStartHarness({
          identity: {
            canonicalKey: "github.com/markwai/pkmn-sleep",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://github.com/markwai/pkmn-sleep.git",
            },
            rootPath: dir,
          },
          existingProject: {
            id: existingId,
            workspaceRoot: dir,
            archivedAt: "2026-01-02T00:00:00.000Z",
          },
        });
        const result = yield* Effect.gen(function* () {
          const start = yield* ProjectCloneStart.makeStart;
          return yield* start({
            ...startInput,
            title: "pkmn-sleep",
            remoteUrl: "https://github.com/markwai/pkmn-sleep",
            destinationPath: dir,
            reuseExistingCheckout: true,
          });
        }).pipe(Effect.provide(harness.layer));

        expect(result.projectId).toBe(existingId);
        expect(result.existingCheckout).toBe(true);
        expect(harness.unarchived).toEqual([existingId]);
        expect(harness.cloned).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("returns an already-active project without unarchiving it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-existing-active-" });
        yield* fs.makeDirectory(path.join(dir, ".git"), { recursive: true });
        yield* fs.writeFileString(path.join(dir, "README.md"), "# pkmn-sleep\n");

        const existingId = ProjectId.make("active-project");
        const harness = makeStartHarness({
          identity: {
            canonicalKey: "github.com/markwai/pkmn-sleep",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://github.com/markwai/pkmn-sleep.git",
            },
            rootPath: dir,
          },
          existingProject: {
            id: existingId,
            workspaceRoot: dir,
            archivedAt: null,
          },
        });
        const result = yield* Effect.gen(function* () {
          const start = yield* ProjectCloneStart.makeStart;
          return yield* start({
            ...startInput,
            title: "pkmn-sleep",
            remoteUrl: "https://github.com/markwai/pkmn-sleep",
            destinationPath: dir,
            reuseExistingCheckout: true,
          });
        }).pipe(Effect.provide(harness.layer));

        expect(result.projectId).toBe(existingId);
        expect(result.existingCheckout).toBe(true);
        expect(harness.unarchived).toEqual([]);
        expect(harness.cloned).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a non-empty folder containing a different repository", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-different-repo-" });
        yield* fs.makeDirectory(path.join(dir, ".git"), { recursive: true });
        yield* fs.writeFileString(path.join(dir, "README.md"), "# other\n");

        const harness = makeStartHarness({
          identity: {
            canonicalKey: "github.com/markwai/other-repo",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://github.com/markwai/other-repo.git",
            },
            rootPath: dir,
          },
        });
        const error = yield* Effect.gen(function* () {
          const start = yield* ProjectCloneStart.makeStart;
          return yield* Effect.flip(
            start({
              ...startInput,
              title: "pkmn-sleep",
              remoteUrl: "https://github.com/markwai/pkmn-sleep",
              destinationPath: dir,
              reuseExistingCheckout: true,
            }),
          );
        }).pipe(Effect.provide(harness.layer));

        expect(error.message).toBe(
          `${dir} already contains a different repository. Move it or change the clone folder in Settings.`,
        );
        expect(harness.created).toEqual([]);
        expect(harness.cloned).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a folder containing only .git with no working-tree files", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-only-" });
        yield* fs.makeDirectory(path.join(dir, ".git", "refs", "heads"), { recursive: true });
        yield* fs.writeFileString(path.join(dir, ".git", "packed-refs"), "# pack-refs\n");

        const harness = makeStartHarness({
          identity: {
            canonicalKey: "github.com/markwai/pkmn-sleep",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://github.com/markwai/pkmn-sleep.git",
            },
            rootPath: dir,
          },
        });
        const error = yield* Effect.gen(function* () {
          const start = yield* ProjectCloneStart.makeStart;
          return yield* Effect.flip(
            start({
              ...startInput,
              title: "pkmn-sleep",
              remoteUrl: "https://github.com/markwai/pkmn-sleep",
              destinationPath: dir,
              reuseExistingCheckout: true,
            }),
          );
        }).pipe(Effect.provide(harness.layer));

        expect(error.message).toBe("Destination path already exists and is not empty.");
        expect(harness.created).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a folder whose resolved repository root is a parent directory", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-subdir-repo-" });
        const subdir = path.join(root, "nested");
        // Empty nested/.git plus a file passes hasUsableCheckout, exercising the root-path guard.
        yield* fs.makeDirectory(path.join(subdir, ".git"), { recursive: true });
        yield* fs.writeFileString(path.join(subdir, "file.txt"), "hi\n");

        const harness = makeStartHarness({
          identity: {
            canonicalKey: "github.com/markwai/pkmn-sleep",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://github.com/markwai/pkmn-sleep.git",
            },
            rootPath: root,
          },
        });
        const error = yield* Effect.gen(function* () {
          const start = yield* ProjectCloneStart.makeStart;
          return yield* Effect.flip(
            start({
              ...startInput,
              title: "pkmn-sleep",
              remoteUrl: "https://github.com/markwai/pkmn-sleep",
              destinationPath: subdir,
              reuseExistingCheckout: true,
            }),
          );
        }).pipe(Effect.provide(harness.layer));

        expect(error.message).toBe("Destination path already exists and is not empty.");
        expect(harness.created).toEqual([]);
        expect(harness.cloned).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a folder with .git when repository identity cannot be resolved", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-no-remote-" });
        yield* fs.makeDirectory(path.join(dir, ".git"), { recursive: true });
        yield* fs.writeFileString(path.join(dir, "README.md"), "# local only\n");

        const harness = makeStartHarness({ identity: null });
        const error = yield* Effect.gen(function* () {
          const start = yield* ProjectCloneStart.makeStart;
          return yield* Effect.flip(
            start({
              ...startInput,
              title: "pkmn-sleep",
              remoteUrl: "https://github.com/markwai/pkmn-sleep",
              destinationPath: dir,
              reuseExistingCheckout: true,
            }),
          );
        }).pipe(Effect.provide(harness.layer));

        expect(error.message).toBe("Destination path already exists and is not empty.");
        expect(harness.created).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "unarchives an archived project with a fresh commandId after re-cloning a deleted folder",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-reclone-archived-" });
          const dir = path.join(parent, "pkmn-sleep");
          const existingId = ProjectId.make("project:archived-deleted-folder");

          const runOnce = () =>
            Effect.gen(function* () {
              const harness = makeStartHarness({
                identity: null,
                destinationNonEmpty: false,
                existingProject: {
                  id: existingId,
                  workspaceRoot: dir,
                  archivedAt: "2026-01-02T00:00:00.000Z",
                },
              });
              const { result, snapshot } = yield* Effect.gen(function* () {
                const start = yield* ProjectCloneStart.makeStart;
                const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
                const collected = yield* tracker.stream.pipe(
                  Stream.takeUntil((clones) => clones[0]?.phase === "done"),
                  Stream.runCollect,
                  Effect.forkChild,
                );
                yield* Effect.yieldNow;
                const started = yield* start({
                  ...startInput,
                  title: "pkmn-sleep",
                  remoteUrl: "https://github.com/markwai/pkmn-sleep",
                  destinationPath: dir,
                  reuseExistingCheckout: true,
                });
                const lists = yield* Fiber.join(collected);
                const done = lists.at(-1)?.[0] ?? null;
                return { result: started, snapshot: done };
              }).pipe(Effect.provide(harness.layer));
              expect(result.projectId).toBe(existingId);
              expect(result.existingCheckout).not.toBe(true);
              expect(snapshot?.phase).toBe("done");
              expect(harness.cloned).toEqual([dir]);
              expect(harness.unarchived).toEqual([existingId]);
              return harness.unarchiveCommandIds[0]!;
            });

          const firstCommandId = yield* runOnce();
          const secondCommandId = yield* runOnce();
          expect(firstCommandId).toContain(`project-clone-unarchive:${existingId}:`);
          expect(secondCommandId).toContain(`project-clone-unarchive:${existingId}:`);
          expect(firstCommandId).not.toBe(secondCommandId);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
