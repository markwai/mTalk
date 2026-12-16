import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ChatAttachmentId,
  CommandId,
  EnvironmentId,
  EventId,
  FleetError,
  GuestMessageId,
  NodeId,
  linkOriginIsFenced,
  MessageId,
  MTALK_APP_PROJECT_ID,
  OrchestratorMcpFailure,
  OrchestrationV2TurnItem,
  type OrchestrationV2ThreadProjection,
  PeerLinkError,
  type Project,
  type TaskFolder,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Context from "effect/Context";
import * as Queue from "effect/Queue";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";

import { ATTACHMENT_UPLOAD_ROUTE_PREFIX } from "../../assets/AttachmentUpload.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import { createAttachmentId, createPendingAttachmentId } from "../../attachmentStore.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerHttp from "../../http.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../../testkit/CapturingCodexAdapter.ts";
import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as FleetService from "../../mtalk/fleet/FleetService.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "../PeerLinks.testkit.ts";
import * as PeerMcpClient from "../PeerMcpClient.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import * as ThreadHandoff from "./ThreadHandoff.ts";

// A thread on the laptop moves to the box: both are real orchestrators, the
// box behind its real /mcp, OAuth and upload route, the laptop linked to it,
// and both with a real clone of the same repository. The thread arrives with
// its conversation and its git work, and only one copy stays live.

const laptop = descriptorOf("environment-laptop", "Laptop", {
  threadMoveWithMessage: true,
  threadHandoffNoProject: true,
  threadHandoffAutoClone: true,
});
const box = descriptorOf("environment-box", "Box", {
  threadMoveWithMessage: true,
  threadHandoffNoProject: true,
  threadHandoffAutoClone: true,
});
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

const git = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "ThreadHandoff.test",
        command: "git",
        cwd,
        args,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }),
    ),
    Effect.map((result) => result.stdout),
    Effect.orDie,
  );

/** An origin and the laptop's and the box's clones of it. */
const makeRepos = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  yield* fileSystem.makeDirectory(seed);
  yield* git(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  yield* git(seed, ["init", "--quiet", "--initial-branch=main"]);
  yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const version = 1;\n");
  yield* git(seed, ["add", "."]);
  yield* git(seed, ["commit", "--quiet", "-m", "start"]);
  yield* git(seed, ["remote", "add", "origin", origin]);
  yield* git(seed, ["push", "--quiet", "origin", "main"]);
  const laptopRepo = path.join(root, "laptop");
  const boxRepo = path.join(root, "box");
  yield* git(root, ["clone", "--quiet", origin, laptopRepo]);
  yield* git(root, ["clone", "--quiet", origin, boxRepo]);
  // A local remote names no repository to match on, so each clone knows the origin by a
  // forge address that git rewrites to the local one.
  const forgeUrl = "https://github.com/acme/handoff-app.git";
  for (const repo of [laptopRepo, boxRepo]) {
    yield* git(repo, ["remote", "set-url", "origin", forgeUrl]);
    yield* git(repo, ["config", `url.${origin}.insteadOf`, forgeUrl]);
  }
  return { root, laptopRepo, boxRepo, origin, forgeUrl };
});

const projectAt = (id: string, workspaceRoot: string): Project => ({
  id: ProjectId.make(id),
  title: "app",
  workspaceRoot,
  // Blank, as a cold enrichment cache leaves it: both sides resolve the
  // clones' shared origin themselves.
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  deletedAt: null,
});

const layerProjects = (projects: ReadonlyArray<Project>) =>
  Layer.effect(
    ProjectService.ProjectService,
    Effect.gen(function* () {
      const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      return ProjectService.ProjectService.of({
        getById: (id: ProjectId) =>
          Effect.succeed(Option.fromNullishOr(projects.find((project) => project.id === id))),
        snapshot: Effect.succeed({
          projects,
          updatedAt: projects[0]?.updatedAt ?? "2026-10-01T00:00:00.000Z",
        }),
        listPage: () =>
          Effect.forEach(projects, (project) =>
            identities
              .resolve(project.workspaceRoot)
              .pipe(Effect.map((repositoryIdentity) => ({ ...project, repositoryIdentity }))),
          ).pipe(Effect.map((listed) => ({ projects: listed, nextCursor: null }))),
      } as unknown as ProjectService.ProjectService["Service"]);
    }),
  );

/** Seeds `projects` into the environment's real ProjectStore so ProjectService resolves them. */
const seedProjects = (projects: ReadonlyArray<Project>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const store = yield* ProjectStore.ProjectStoreV2;
      yield* Effect.forEach(projects, (project, index) =>
        store.apply({
          sequence: index + 1,
          eventId: EventId.make(`seed-project:${project.id}`),
          aggregateKind: "project",
          aggregateId: project.id,
          occurredAt: project.createdAt,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId: project.id,
            title: project.title,
            workspaceRoot: project.workspaceRoot,
            defaultModelSelection: project.defaultModelSelection,
            scripts: project.scripts,
            ...(project.trackedFolders === undefined
              ? {}
              : { trackedFolders: project.trackedFolders }),
            createdAt: project.createdAt,
            updatedAt: project.updatedAt,
          },
        }),
      );
    }),
  ).pipe(Layer.provide(ProjectStore.layer));

/** What each test runs on: a test HTTP server, git, and Node. */
const layerTestHost = Layer.mergeAll(NodeHttpServer.layerTest, VcsProcess.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** A real orchestrator on an in-memory database, with a capturing provider. */
const layerOrchestration = (
  name: string,
  workspace: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  holdTurn?: Effect.Effect<void>,
) => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provideMerge(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provideMerge(layerDatabase)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    {
      name,
      runtimePolicyOverride: {
        cwd: workspace,
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
      },
    },
    ProviderAdapterRegistry.layerSingle(
      makeCapturingCodexAdapter(captured, {
        response: `${name} replied.`,
        modelSelection,
        ...(holdTurn === undefined ? {} : { holdTurn }),
      }),
    ),
    { databaseLayer: layerDatabase },
  );
  return ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
};

const unused = (service: string, method: string) => () => Effect.die(`unused ${service}.${method}`);

/** Fleet as a test drives it; anything else it is asked fails the test. */
const layerFleet = (
  overrides: Partial<FleetService.FleetServiceShape> = {},
): Layer.Layer<FleetService.FleetService> =>
  Layer.succeed(
    FleetService.FleetService,
    FleetService.FleetService.of({
      notifySettings: unused("FleetService", "notifySettings"),
      readPeerUsage: unused("FleetService", "readPeerUsage"),
      search: unused("FleetService", "search"),
      searchLocalIndex: unused("FleetService", "searchLocalIndex"),
      status: unused("FleetService", "status"),
      updateConfig: unused("FleetService", "updateConfig"),
      syncNow: unused("FleetService", "syncNow"),
      getLocalFeed: unused("FleetService", "getLocalFeed"),
      listRepos: unused("FleetService", "listRepos"),
      listLocalRepos: unused("FleetService", "listLocalRepos"),
      upsertRepo: unused("FleetService", "upsertRepo"),
      importReposJson: unused("FleetService", "importReposJson"),
      ensureRepo: unused("FleetService", "ensureRepo"),
      previewCloneDestination: unused("FleetService", "previewCloneDestination"),
      ...overrides,
    }),
  );

/** Clones the box reports by `get`; it starts none of its own. */
const layerCloneTracker = (
  get: ProjectCloneTracker.ProjectCloneTracker["Service"]["get"],
): Layer.Layer<ProjectCloneTracker.ProjectCloneTracker> =>
  Layer.succeed(
    ProjectCloneTracker.ProjectCloneTracker,
    ProjectCloneTracker.ProjectCloneTracker.of({
      start: unused("ProjectCloneTracker", "start"),
      cancel: unused("ProjectCloneTracker", "cancel"),
      retry: unused("ProjectCloneTracker", "retry"),
      discard: unused("ProjectCloneTracker", "discard"),
      get,
      stream: Stream.empty,
    }),
  );

const layerFolders = (scratch?: { readonly projectId: string; readonly root: string }) =>
  Layer.succeed(
    ManagedProjectFolders.ManagedProjectFolders,
    ManagedProjectFolders.ManagedProjectFolders.of({
      scratchRoot: Effect.succeed(
        scratch === undefined ? Option.none() : Option.some(scratch.root),
      ),
      subscribeScratchRootChanges: Effect.succeed(Stream.empty),
      settledScratchRoot: Effect.succeed(
        scratch === undefined ? Option.none() : Option.some(scratch.root),
      ),
      createNamedProject: unused("ManagedProjectFolders", "createNamedProject"),
      namedProjectsRoot: "/p",
      isScratchProject: (projectId) => Effect.succeed(projectId === scratch?.projectId),
      ensureScratchProject:
        scratch === undefined
          ? Effect.failSync(
              () =>
                new ManagedProjectFolders.ScratchUnavailableError({
                  baseDir: "/p",
                  tried: [{ path: "/p", reason: "unavailable in test" }],
                }),
            )
          : Effect.succeed({ projectId: ProjectId.make(scratch.projectId) }),
      folderForThread: ({ threadId: id }) =>
        Effect.gen(function* () {
          if (scratch === undefined) return Option.none();
          const folder = `${scratch.root}/${id.replace(/[^A-Za-z0-9]/g, "-")}`;
          yield* FileSystem.FileSystem.pipe(
            Effect.flatMap((fileSystem) => fileSystem.makeDirectory(folder, { recursive: true })),
            Effect.orDie,
          );
          return Option.some(folder);
        }).pipe(Effect.provide(NodeServices.layer)),
    }),
  );

/** The box: its real tools on a real /mcp, with uploads, on its own repo. */
const serveBox = (
  boxRepo: string,
  stateDir: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  projects: ReadonlyArray<Project> = [projectAt("project:box", boxRepo)],
  descriptor = box,
  scratch?: { readonly projectId: string; readonly root: string },
  fleetLayer?: Layer.Layer<FleetService.FleetService>,
  cloneTrackerLayer?: Layer.Layer<ProjectCloneTracker.ProjectCloneTracker>,
) =>
  Effect.gen(function* () {
    const core = yield* Layer.mergeAll(
      ThreadImportService.layer.pipe(
        Layer.provideMerge(layerOrchestration("box", boxRepo, captured)),
      ),
      VcsProcess.layer,
    ).pipe(
      Layer.provide(DocumentText.layer),
      Layer.provide(NodeCrypto.layer),
      // Not merged out: uploads are signed, stored and read with the served peer's own.
      Layer.provide(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), stateDir)),
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
      Layer.build,
    );
    const layerCore = Layer.succeedContext(core);
    // One signer for the tool that signs an upload URL and the route that checks it.
    const layerUploads = Layer.succeedContext(
      yield* Layer.mergeAll(AssetSigner.layer, DocumentText.layer).pipe(
        Layer.provide(
          ServerSecretStore.layer.pipe(
            Layer.provideMerge(ServerConfig.layerTest(process.cwd(), stateDir)),
          ),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.build,
      ),
    );
    const layerBoxEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(descriptor.environmentId),
      getDescriptor: Effect.succeed(descriptor),
    });
    const layerBoxPeerLinks = PeerMcpClient.layer.pipe(
      Layer.provideMerge(PeerLinks.layer),
      Layer.provide(FetchHttpClient.layer),
    );
    const layerBoxSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
      Layer.provideMerge(seedProjects(projects)),
      Layer.provideMerge(layerFolders(scratch)),
      Layer.provide(layerBoxPeerLinks),
      Layer.provide(layerBoxEnv),
      Layer.provide(FetchHttpClient.layer),
    );
    const tools = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerAttachmentToolkit,
      McpHttpServer.layerMtalkFleetToolkit,
    ).pipe(
      Layer.provide(fleetLayer ?? layerFleet()),
      Layer.provide(HandoffImport.layer.pipe(Layer.provide(HandoffGit.layer))),
      Layer.provide(
        layerProjects(projects).pipe(Layer.provideMerge(RepositoryIdentityResolver.layer)),
      ),
      Layer.provide(layerFolders(scratch)),
      Layer.provide(cloneTrackerLayer ?? Layer.empty),
      Layer.provide(layerBoxSupport),
      Layer.provide(layerCore),
      Layer.provide(layerUploads),
      Layer.provide(NodeCrypto.layer),
    );
    // Uploads land in the box's own state, where its thread imports claim them.
    const served = yield* servePeer(
      descriptor,
      tools,
      ServerHttp.layerAttachmentUploadRoute,
      stateDir,
    ).pipe(Effect.provide(Layer.merge(layerCore, layerUploads)));
    return {
      ...served,
      orchestrator: Context.get(core, Orchestrator.OrchestratorV2),
      settings: Context.get(core, ServerSettings.ServerSettingsService),
    };
  });

/** The laptop: a real orchestrator with a thread mid-conversation, linked to the box. */
const makeLaptop = (
  laptopRepo: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  holdTurn?: Effect.Effect<void>,
  lostImportReplies?: Ref.Ref<number>,
  pauseFirstPack?: Effect.Effect<void>,
  laptopProjects: ReadonlyArray<Project> = [projectAt("project:laptop", laptopRepo)],
  taskFolder?: TaskFolder,
  /** Runs before each read of a thread's shell by the move. */
  beforeShellRead?: Effect.Effect<void>,
  /** Fails the move's own resolves of a link, as an address that stops answering does. */
  failResolve?: PeerLinkError,
  // Runs after each settle reads a thread's turns, before it acts on them.
  afterSettleReadsTurns?: Effect.Effect<void>,
  scratchProjectId?: string,
) =>
  Effect.gen(function* () {
    const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
    const core = yield* layerOrchestration("laptop", laptopRepo, captured, holdTurn).pipe(
      Layer.provideMerge(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-laptop-" }),
          ),
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
      Layer.build,
    );
    const forwarding =
      lostImportReplies === undefined
        ? PeerForwarding.layer
        : Layer.effect(
            PeerForwarding.PeerForwarding,
            Effect.gen(function* () {
              const peer = yield* PeerForwarding.PeerForwarding;
              return PeerForwarding.PeerForwarding.of({
                ...peer,
                call: (scope, tool, environmentId, input) =>
                  peer.call(scope, tool, environmentId, input).pipe(
                    Effect.tap(() =>
                      tool.name === "t3_thread_import"
                        ? Ref.getAndUpdate(lostImportReplies, (count) =>
                            Math.max(0, count - 1),
                          ).pipe(
                            Effect.flatMap((count) =>
                              count > 0
                                ? Effect.fail(
                                    new OrchestratorMcpFailure({
                                      code: "orchestration_error",
                                      message: "The linked environment stopped answering.",
                                    }),
                                  )
                                : Effect.void,
                            ),
                          )
                        : Effect.void,
                    ),
                  ),
              });
            }),
          ).pipe(Layer.provide(PeerForwarding.layer));
    const handoffGit =
      pauseFirstPack === undefined
        ? HandoffGit.layer
        : Layer.effect(
            HandoffGit.HandoffGit,
            Effect.gen(function* () {
              const git = yield* HandoffGit.HandoffGit;
              const first = yield* Ref.make(true);
              return HandoffGit.HandoffGit.of({
                ...git,
                pack: (input) =>
                  Ref.getAndSet(first, false).pipe(
                    Effect.flatMap((pause) => (pause ? pauseFirstPack : Effect.void)),
                    Effect.andThen(git.pack(input)),
                  ),
              });
            }),
          ).pipe(Layer.provide(HandoffGit.layer));
    const threadsHere =
      afterSettleReadsTurns === undefined && beforeShellRead === undefined
        ? Layer.empty
        : Layer.effect(
            ThreadManagement.ThreadManagementService,
            Effect.gen(function* () {
              const threads = yield* ThreadManagement.ThreadManagementService;
              return ThreadManagement.ThreadManagementService.of({
                ...threads,
                getThreadShell: (id) =>
                  Effect.andThen(beforeShellRead ?? Effect.void, threads.getThreadShell(id)),
                getThreadRecords: (id, kinds, options) => {
                  const read: ReadonlyArray<string> = kinds;
                  return threads
                    .getThreadRecords(id, kinds, options)
                    .pipe(
                      Effect.tap(() =>
                        read.includes("runs") && read.includes("messages")
                          ? (afterSettleReadsTurns ?? Effect.void)
                          : Effect.void,
                      ),
                    );
                },
              });
            }),
          ).pipe(Layer.provide(Layer.succeedContext(core)));
    const layerTaskFolders =
      taskFolder === undefined
        ? Layer.empty
        : Layer.effect(
            TaskFolders.TaskFolders,
            Effect.map(TaskFolders.TaskFolders, (real) =>
              TaskFolders.TaskFolders.of({
                ...real,
                find: (target) =>
                  Effect.succeed(target.startsWith(taskFolder.root) ? taskFolder : null),
              }),
            ),
          );
    const layerHere = ThreadHandoff.layer.pipe(
      Layer.provide(
        failResolve === undefined
          ? Layer.empty
          : Layer.effect(
              PeerLinks.PeerLinks,
              Effect.gen(function* () {
                const links = yield* PeerLinks.PeerLinks;
                return PeerLinks.PeerLinks.of({
                  ...links,
                  resolve: () => Effect.fail(failResolve),
                });
              }),
            ),
      ),
      Layer.provide(DocumentText.layer),
      Layer.provideMerge(forwarding),
      Layer.provide(handoffGit),
      Layer.provide(layerTaskFolders),
      Layer.provide(
        layerProjects(laptopProjects).pipe(Layer.provideMerge(RepositoryIdentityResolver.layer)),
      ),
      // The stub answers ThreadHandoff before the support graph's real folders can.
      Layer.provide(
        layerFolders(
          scratchProjectId === undefined ? undefined : { projectId: scratchProjectId, root: "" },
        ),
      ),
      Layer.provide(
        McpToolkitSupport.layerMcpToolkitSupport.pipe(
          Layer.provideMerge(
            layerFolders(
              scratchProjectId === undefined
                ? undefined
                : { projectId: scratchProjectId, root: "" },
            ),
          ),
        ),
      ),
      Layer.provide(seedProjects(laptopProjects)),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(laptop.environmentId),
          getDescriptor: Effect.succeed(laptop),
        }),
      ),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(threadsHere),
      Layer.provide(Layer.succeedContext(core)),
      Layer.provide(VcsProcess.layer),
      Layer.provide(NodeCrypto.layer),
      // Uploads go to the box's own address, not the test server's.
      Layer.provide(FetchHttpClient.layer),
      Layer.provideMerge(NodeServices.layer),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    return {
      links: Context.get(linking, PeerLinks.PeerLinks),
      sink: Context.get(core, EventSink.EventSinkV2),
      orchestrator: Context.get(core, Orchestrator.OrchestratorV2),
      threads: Context.get(core, ThreadManagement.ThreadManagementService),
      handoff: Context.get(here, ThreadHandoff.ThreadHandoff),
      config: Context.get(core, ServerConfig.ServerConfig),
    };
  });

const threadId = ThreadId.make("thread:laptop-login");

/** The laptop's thread: one finished turn about the bug, on the laptop's checkout. */
const createThread = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  laptopRepo: string,
  id = threadId,
) =>
  laptopEnv.orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:create:${id}`),
    threadId: id,
    projectId: ProjectId.make("project:laptop"),
    title: "Flaky login test",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: laptopRepo,
  });

const seedThread = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, laptopRepo: string) =>
  Effect.gen(function* () {
    yield* createThread(laptopEnv, laptopRepo);
    yield* laptopEnv.orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:send:laptop-login"),
      threadId,
      messageId: MessageId.make("message:laptop-login:1"),
      text: "LAPTOP_QUESTION: why does the login test flake?",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    yield* idle(laptopEnv.orchestrator, threadId);
  });

/** The thread's projection once `done` holds, read after each of its events. */
const until = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  id: ThreadId,
  done: (projection: OrchestrationV2ThreadProjection) => boolean,
) =>
  orchestrator.streamStoredEvents.pipe(
    Stream.filter((stored) => stored.event.threadId === id),
    Stream.mapEffect(() => orchestrator.getThreadProjection(id)),
    Stream.filter(done),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.orDie,
  );

const idle = (orchestrator: Orchestrator.OrchestratorV2["Service"], id: ThreadId) =>
  until(
    orchestrator,
    id,
    (projection) =>
      projection.runs.length > 0 &&
      projection.runs.every(
        (run) => !["queued", "starting", "running", "waiting", "preparing"].includes(run.status),
      ),
  );

it.live("finishes the original thread move after disconnecting during packaging", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const packaging = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        Deferred.succeed(packaging, undefined).pipe(Effect.andThen(Deferred.await(resume))),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);

      const request = yield* a.handoff
        .start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(packaging);
      const source = yield* a.orchestrator.getThreadProjection(threadId);
      // A WebSocket disconnect interrupts its outstanding request.
      const disconnect = yield* Fiber.interrupt(request).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(disconnect);

      const after = yield* until(
        a.orchestrator,
        threadId,
        ({ thread }) => thread.handoff?.state === "departed",
      );
      expect(after.thread.handoff?.handoffId).toBe(source.thread.handoff?.handoffId);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  { lost: 0, checkoutRemoved: false },
  { lost: 2, checkoutRemoved: false },
  { lost: 2, checkoutRemoved: true },
])(
  "a thread moves with its conversation and work after $lost lost import replies (checkout removed: $checkoutRemoved)",
  ({ lost, checkoutRemoved }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), boxTurns);
        const dropped = yield* Ref.make(lost);
        const a = yield* makeLaptop(laptopRepo, laptopTurns, undefined, dropped);
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, laptopRepo);

        // The thread's work on the laptop: an unpushed commit, then uncommitted edits.
        yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 2;\n",
        );
        yield* git(laptopRepo, ["commit", "--quiet", "-am", "unpushed fix"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 3;\n",
        );
        yield* fileSystem.writeFileString(path.join(laptopRepo, "notes.md"), "# findings\n");

        expect(yield* a.handoff.options(threadId)).toEqual([
          {
            environmentId: box.environmentId,
            label: "Box",
            projectId: "project:box",
            reason: null,
            moveWithMessage: true,
          },
        ]);
        const start = a.handoff.start({ threadId, environmentId: box.environmentId });
        if (lost > 0) {
          yield* Effect.flip(start);
          const before = yield* a.orchestrator.getThreadProjection(threadId);
          expect(before.thread.handoff?.state).toBe("departing");
          if (checkoutRemoved) {
            expect((yield* b.orchestrator.getShellSnapshot()).threads).toHaveLength(1);
            yield* fileSystem.remove(laptopRepo, { recursive: true });
          }
          yield* a.handoff.settle(threadId);
        } else {
          yield* start;
        }
        const source = yield* a.orchestrator.getThreadProjection(threadId);
        const moved = source.thread.handoff;
        expect(moved?.state).toBe("departed");
        if (moved?.state !== "departed") return;

        // On the box: the thread, its history, its first run with that context.
        const there = yield* idle(b.orchestrator, moved.threadId);
        expect(there.thread.historyOrigin).toBe("v1_import");
        expect(there.messages.some((message) => message.text.includes("LAPTOP_QUESTION"))).toBe(
          true,
        );
        const [firstTurn] = yield* Ref.get(boxTurns);
        expect(firstTurn?.text).toContain("LAPTOP_QUESTION");
        expect(firstTurn?.text).toContain("Continue where it left off.");
        // ...in a new worktree on the branch, with the commit and the edits.
        const worktree = there.thread.worktreePath!;
        expect(there.thread.branch).toBe("fix/login");
        expect((yield* git(worktree, ["log", "-1", "--format=%s"])).trim()).toBe("unpushed fix");
        expect(yield* fileSystem.readFileString(path.join(worktree, "app.ts"))).toBe(
          "export const version = 3;\n",
        );
        expect(yield* fileSystem.readFileString(path.join(worktree, "notes.md"))).toBe(
          "# findings\n",
        );

        // On the laptop: read-only, pointing at the box.
        const here = yield* a.orchestrator.getThreadProjection(threadId);
        expect(here.thread.handoff).toMatchObject({ state: "departed", threadId: moved.threadId });
        const refused = yield* a.orchestrator
          .dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:send:after-move"),
            threadId,
            messageId: MessageId.make("message:after-move"),
            text: "Still here?",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          })
          .pipe(Effect.flip);
        expect(refused.message).toBe("This thread moved to Box. Continue it there.");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread whose subagents were stopped moves with their task and their work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const releases = yield* Queue.unbounded<void>();
      const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
      yield* linkTo(a.links, b, "full-access");
      const seeding = yield* seedThread(a, laptopRepo).pipe(Effect.forkScoped);
      const asked = (yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      )).runs.at(-1)!;
      yield* a.orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("command:delegate:laptop-login"),
        parentThreadId: threadId,
        parentRunId: asked.id,
        parentNodeId: asked.rootNodeId!,
        task: "SUBAGENT_TASK: bisect the flake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      // The thread's own turn ends; its subagent is still at work.
      yield* Queue.offer(releases, undefined);
      yield* Fiber.join(seeding);
      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused.message).toContain("subagents are still working");

      yield* a.threads.stopDelegatedTasks({
        threadId,
        commandId: CommandId.make("command:delegate:laptop-login:stop"),
      });
      // The subagent worked in a checkout of its own, and left a file there.
      const child = (yield* a.orchestrator.getThreadProjection(threadId)).subagents[0]!
        .childThreadId!;
      const own = path.join(root, "laptop-subagent");
      yield* git(laptopRepo, ["worktree", "add", "--quiet", "-b", "sub/bisect", own]);
      // Only the subagent branch uses LFS.
      yield* fileSystem.writeFileString(
        path.join(own, "asset.bin"),
        `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 123\n`,
      );
      yield* git(own, ["add", "asset.bin"]);
      yield* git(own, ["commit", "--quiet", "-m", "Add LFS asset"]);
      yield* git(own, ["push", "--quiet", "--no-verify", "origin", "HEAD"]);
      yield* fileSystem.writeFileString(path.join(own, "bisect.md"), "# first bad commit\n");
      yield* a.orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:delegate:laptop-login:checkout"),
        threadId: child,
        branch: "sub/bisect",
        worktreePath: own,
      });
      const [stopped] = (yield* until(a.orchestrator, threadId, (projection) =>
        ["cancelled", "interrupted"].includes(projection.subagents[0]?.status ?? ""),
      )).subagents;
      // Nothing here delivers the stop note to the thread, which is what clears the task.
      yield* a.orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("command:delegate:laptop-login:dispose"),
        parentThreadId: threadId,
        taskId: stopped!.id,
      });
      // The newest result alone exceeds one report chunk. Older reports exhaust both budgets.
      const newest = "結果".repeat(3900) + " NEWEST_RESULT";
      yield* a.sink.write({
        events: [
          {
            type: "message.updated",
            threadId,
            runId: asked.id,
            id: EventId.make("event:laptop:answer"),
            occurredAt: stopped!.updatedAt,
            payload: {
              id: MessageId.make("message:laptop:answer"),
              threadId,
              runId: asked.id,
              nodeId: asked.rootNodeId,
              role: "assistant",
              text: "LAPTOP_ANSWER: retry race. " + "trace ".repeat(1000),
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: stopped!.updatedAt,
              updatedAt: stopped!.updatedAt,
            },
          },
          {
            type: "subagent.updated",
            threadId,
            id: EventId.make("event:report:latest"),
            occurredAt: stopped!.updatedAt,
            payload: { ...stopped!, startedAt: stopped!.updatedAt, result: newest },
          },
          ...Array.from({ length: 21 }, (_, index) => ({
            type: "subagent.updated" as const,
            threadId,
            id: EventId.make(`event:report:${index}`),
            occurredAt: stopped!.updatedAt,
            payload: {
              ...stopped!,
              id: NodeId.make(`node:report:${index}`),
              childThreadId: null,
              startedAt: null,
              origin: "provider_native" as const,
              status: "completed" as const,
              prompt: `Check log ${index} for retries`,
              result: `LOG_RESULT ${index} found retries ` + "x".repeat(7900),
            },
          })),
        ],
      });
      yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      if (moved?.state !== "departed") return yield* Effect.die("the thread did not move");
      const there = yield* idle(b.orchestrator, moved.threadId);
      const reports = there.messages.find((message) =>
        message.text.includes("Task: SUBAGENT_TASK: bisect the flake"),
      );
      expect(reports?.role).toBe("assistant");
      expect(reports?.text).toContain("(interrupted)");
      const branch = `t3code/moved/${moved.handoffId.slice(0, 8)}/1-sub-bisect`;
      expect(there.thread.movedSubagentBranches).toEqual([branch]);
      const first = (yield* Ref.get(turns)).find((turn) => turn.threadId === moved.threadId);
      expect(first?.text).toContain(`${branch} (Git LFS pointers)`);
      expect(first?.text).toContain("LFS endpoint already trusted on this machine");
      expect(first?.text).toContain("LOG_RESULT");
      expect(first?.text).toContain("SUBAGENT_TASK");
      expect(first?.text).toContain("NEWEST_RESULT");
      expect(first?.text).toContain("LAPTOP_QUESTION");
      expect(first?.text).toContain("LAPTOP_ANSWER");
      const summary = there.contextHandoffs[0]?.summaryText;
      expect(summary).toContain("LAPTOP_QUESTION");
      expect(summary).toContain("LAPTOP_ANSWER");
      const history = there.messages.map((message) => message.text).join("\n");
      expect(history).toContain("Check log 0 for retries");
      expect(history).toContain("LOG_RESULT 0 found retries");
      expect(reports?.text).toContain(`here as the branch ${branch}, whose last commit holds`);
      expect((yield* git(boxRepo, ["show", `${branch}:bisect.md`])).trim()).toBe(
        "# first bad commit",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread outside git does not arrive without its files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
      const laptopFolder = path.join(root, "laptop-scratch");
      const boxFolder = path.join(root, "box-scratch");
      yield* fileSystem.makeDirectory(laptopFolder);
      yield* fileSystem.makeDirectory(boxFolder);
      yield* fileSystem.writeFileString(path.join(laptopFolder, "notes.md"), "# findings\n");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxFolder, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopFolder, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopFolder);

      // Options mark a plain non-Git folder as conversation-only and offer non-archived destination projects.
      expect(yield* a.handoff.options(threadId)).toEqual([
        {
          environmentId: box.environmentId,
          label: "Box",
          projectId: null,
          projectSelectionRequired: true,
          conversationOnly: true,
          scratchChoiceAvailable: true,
          reason: "Choose the destination project for this thread.",
          projectChoices: [
            { id: ProjectId.make("project:box"), title: "app", workspaceRoot: boxFolder },
          ],
          moveWithMessage: true,
        },
      ]);
      // Without explicit opt-in (`conversationOnly: true`), moving outside Git is still refused.
      const started = yield* Effect.result(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        }),
      );
      expect(started._tag).toBe("Failure");
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(moved?.state).not.toBe("departed");

      // With explicit opt-in (`conversationOnly: true`), the conversation moves cleanly.
      const optedIn = yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
        conversationOnly: true,
      });
      expect(optedIn.state).toBe("departed");
      if (optedIn.state !== "departed") return;
      const there = yield* idle(b.orchestrator, optedIn.threadId);
      expect(there.thread.projectId).toBe("project:box");
      expect(yield* fileSystem.exists(path.join(boxFolder, "notes.md"))).toBe(false);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  'a "No project" thread moves with its scratch files into a fresh scratch folder on target',
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-scratch-handoff-" });
        const laptopScratchRoot = path.join(root, "laptop-scratch-root");
        const laptopThreadFolder = path.join(laptopScratchRoot, "2026-12-11-notes-abc");
        const boxScratchRoot = path.join(root, "box-scratch-root");
        const boxOther = path.join(root, "box-other");
        for (const folder of [laptopScratchRoot, laptopThreadFolder, boxScratchRoot, boxOther]) {
          yield* fileSystem.makeDirectory(folder, { recursive: true });
        }
        yield* fileSystem.writeFileString(
          path.join(laptopThreadFolder, "findings.md"),
          "# scratch findings\n",
        );
        yield* fileSystem.makeDirectory(path.join(laptopThreadFolder, "sub"), { recursive: true });
        yield* fileSystem.writeFileString(path.join(laptopThreadFolder, "sub", "data.txt"), "42\n");
        // A .git folder inside scratch is skipped rather than failing the move.
        yield* fileSystem.makeDirectory(path.join(laptopThreadFolder, ".git"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(laptopThreadFolder, ".git", "HEAD"),
          "ref: refs/heads/main\n",
        );

        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(
          boxScratchRoot,
          path.join(root, "box-state"),
          turns,
          [
            projectAt("project:box-other", boxOther),
            projectAt("project:box-scratch", boxScratchRoot),
          ],
          box,
          { projectId: "project:box-scratch", root: boxScratchRoot },
        );
        const a = yield* makeLaptop(
          laptopScratchRoot,
          turns,
          undefined,
          undefined,
          undefined,
          [projectAt("project:laptop", laptopScratchRoot)],
          undefined,
          undefined,
          undefined,
          undefined,
          "project:laptop",
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, laptopThreadFolder);

        const opts = yield* a.handoff.optionsWithContext(threadId);
        expect(opts.transferKind).toBe("scratch");
        expect(opts.scratchNotice).toContain(".git");
        expect(opts.options).toEqual([
          {
            environmentId: box.environmentId,
            label: "Box",
            projectId: ProjectId.make("project:box-scratch"),
            targetScratch: true,
            reason: null,
            moveWithMessage: true,
            scratchNotice: opts.scratchNotice,
          },
        ]);

        const moved = yield* a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          scratch: true,
        });
        expect(moved.state).toBe("departed");
        if (moved.state !== "departed") return;
        const there = yield* idle(b.orchestrator, moved.threadId);
        expect(there.thread.projectId).toBe("project:box-scratch");
        expect(there.thread.worktreePath).not.toBeNull();
        expect(there.thread.worktreePath).not.toBe(boxScratchRoot);
        expect(
          yield* fileSystem.readFileString(path.join(there.thread.worktreePath!, "findings.md")),
        ).toBe("# scratch findings\n");
        expect(
          yield* fileSystem.readFileString(
            path.join(there.thread.worktreePath!, "sub", "data.txt"),
          ),
        ).toBe("42\n");
        expect(yield* fileSystem.exists(path.join(there.thread.worktreePath!, ".git"))).toBe(false);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live('a "No project" thread refuses an older peer that lacks threadHandoffNoProject', () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-scratch-old-" });
      const laptopScratchRoot = path.join(root, "laptop-scratch-root");
      const laptopThreadFolder = path.join(laptopScratchRoot, "thread-1");
      const boxOther = path.join(root, "box-other");
      for (const folder of [laptopScratchRoot, laptopThreadFolder, boxOther]) {
        yield* fileSystem.makeDirectory(folder, { recursive: true });
      }
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const oldBox = descriptorOf("environment-box", "Box", { threadMoveWithMessage: true });
      const b = yield* serveBox(
        boxOther,
        path.join(root, "box-state"),
        turns,
        [projectAt("project:box", boxOther)],
        oldBox,
      );
      const a = yield* makeLaptop(
        laptopScratchRoot,
        turns,
        undefined,
        undefined,
        undefined,
        [projectAt("project:laptop", laptopScratchRoot)],
        undefined,
        undefined,
        undefined,
        undefined,
        "project:laptop",
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopThreadFolder);

      const [option] = yield* a.handoff.options(threadId);
      expect(option?.reason).toContain("Update mTalk on Box");
      const failed = yield* Effect.flip(
        a.handoff.start({ threadId, environmentId: oldBox.environmentId, scratch: true }),
      );
      expect(failed.message).toContain("Update mTalk on Box");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "refuses conversation-only moves on an older peer and refuses Your mTalk App as source or target",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-nongit-guards-" });
        const laptopFolder = path.join(root, "laptop-plain");
        const boxFolder = path.join(root, "box-plain");
        yield* fileSystem.makeDirectory(laptopFolder, { recursive: true });
        yield* fileSystem.makeDirectory(boxFolder, { recursive: true });

        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const oldBox = descriptorOf("environment-box", "Box", { threadMoveWithMessage: true });
        const b = yield* serveBox(
          boxFolder,
          path.join(root, "box-state"),
          turns,
          [projectAt("project:box", boxFolder), projectAt(MTALK_APP_PROJECT_ID, boxFolder)],
          oldBox,
        );
        const a = yield* makeLaptop(laptopFolder, turns, undefined, undefined, undefined, [
          projectAt("project:laptop", laptopFolder),
          projectAt(MTALK_APP_PROJECT_ID, laptopFolder),
        ]);
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, laptopFolder);

        // Older peer lacking threadHandoffNoProject is blocked for non-Git moves.
        const [opt] = yield* a.handoff.options(threadId);
        expect(opt?.reason).toContain("Update mTalk on Box");
        const oldRefused = yield* Effect.flip(
          a.handoff.start({
            threadId,
            environmentId: oldBox.environmentId,
            projectId: ProjectId.make("project:box"),
            conversationOnly: true,
          }),
        );
        expect(oldRefused.message).toContain("Update mTalk on Box");

        // Upgrading peer still refuses MTALK_APP_PROJECT_ID as destination.
        yield* Ref.set(
          b.descriptor,
          descriptorOf("environment-box", "Box", {
            threadMoveWithMessage: true,
            threadHandoffNoProject: true,
          }),
        );
        const appDestRefused = yield* Effect.flip(
          a.handoff.start({
            threadId,
            environmentId: oldBox.environmentId,
            projectId: MTALK_APP_PROJECT_ID,
            conversationOnly: true,
          }),
        );
        expect(appDestRefused.message).toContain("Your mTalk App");

        // An invalid explicit projectHint outside the target's active choices is rejected.
        const unknownProjectRefused = yield* Effect.flip(
          a.handoff.start({
            threadId,
            environmentId: oldBox.environmentId,
            projectId: ProjectId.make("project:does-not-exist"),
            conversationOnly: true,
          }),
        );
        expect(unknownProjectRefused.reason).toBe("project_required");

        // Proposing Your mTalk App as destination is refused.
        const proposeTargetRefused = yield* Effect.flip(
          a.handoff.propose(
            {
              environmentId: laptop.environmentId,
              requestNamespace: "test",
              thread: {
                threadId,
                providerSessionId: "session",
                providerInstanceId: modelSelection.instanceId,
              },
              client: undefined,
              capabilities: new Set(["orchestration"]),
              issuedAt: 0,
            },
            {
              environmentId: oldBox.environmentId,
              projectId: MTALK_APP_PROJECT_ID,
              continuationPrompt: "Continue",
            },
          ),
        );
        expect(proposeTargetRefused.message).toContain("Your mTalk App");

        // A thread inside MTALK_APP_PROJECT_ID is classified as reserved_app and refused.
        const appThreadId = ThreadId.make("thread:mtalk-app");
        yield* a.orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:create:mtalk-app"),
          threadId: appThreadId,
          projectId: MTALK_APP_PROJECT_ID,
          title: "App thread",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: laptopFolder,
        });
        const appOpts = yield* a.handoff.optionsWithContext(appThreadId);
        expect(appOpts.transferKind).toBe("reserved_app");
        const appSourceRefused = yield* Effect.flip(
          a.handoff.start({
            threadId: appThreadId,
            environmentId: oldBox.environmentId,
            projectId: ProjectId.make("project:box"),
            conversationOnly: true,
          }),
        );
        expect(appSourceRefused.message).toContain("Your mTalk App");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "refuses a queued conversation-only move if the turn creates the folder's first Git commit",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-unborn-commit-" });
        const laptopUnborn = path.join(root, "laptop-unborn");
        const boxFolder = path.join(root, "box-folder");
        yield* fileSystem.makeDirectory(laptopUnborn, { recursive: true });
        yield* fileSystem.makeDirectory(boxFolder, { recursive: true });
        yield* git(laptopUnborn, ["init", "--quiet", "--initial-branch=main"]);
        yield* git(laptopUnborn, ["config", "user.email", "test@example.com"]);
        yield* git(laptopUnborn, ["config", "user.name", "Test"]);

        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxFolder, path.join(root, "box-state"), turns);
        const releases = yield* Queue.unbounded<void>();
        const a = yield* makeLaptop(laptopUnborn, turns, Queue.take(releases));
        yield* linkTo(a.links, b, "full-access");
        yield* a.handoff.start_();
        yield* createThread(a, laptopUnborn);
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:send:unborn-turn"),
          threadId,
          messageId: MessageId.make("message:unborn-turn"),
          text: "Init commit",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        yield* until(a.orchestrator, threadId, (projection) =>
          projection.runs.some((run) => run.status === "running"),
        );
        const queued = yield* a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
          conversationOnly: true,
          message: movingMessage("CARRY: run there."),
        });
        expect(queued.state).toBe("pending");

        // While the turn ran, the repo received its first commit and became packable Git.
        yield* fileSystem.writeFileString(path.join(laptopUnborn, "index.ts"), "export {};\n");
        yield* git(laptopUnborn, ["add", "."]);
        yield* git(laptopUnborn, ["commit", "--quiet", "-m", "initial commit"]);
        yield* Queue.offer(releases, undefined);

        const failed = (yield* until(
          a.orchestrator,
          threadId,
          ({ thread }) => thread.handoff?.state === "failed",
        )).thread.handoff;
        expect(failed).toMatchObject({
          state: "failed",
          lastError: "This folder now has Git commits. Move it again to bring its code along.",
        });
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

/** A second repository each side's project tracks beside its root, cloned from one origin. */
const makeLib = (root: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const libOrigin = path.join(root, "lib-origin.git");
    const libSeed = path.join(root, "lib-seed");
    const laptopLib = path.join(root, "laptop-lib");
    const boxLib = path.join(root, "box-lib");
    yield* fileSystem.makeDirectory(libSeed);
    yield* git(root, ["init", "--quiet", "--bare", "--initial-branch=main", libOrigin]);
    yield* git(libSeed, ["init", "--quiet", "--initial-branch=main"]);
    yield* fileSystem.writeFileString(path.join(libSeed, "lib.ts"), "export const lib = 1;\n");
    yield* git(libSeed, ["add", "."]);
    yield* git(libSeed, ["commit", "--quiet", "-m", "start"]);
    yield* git(libSeed, ["push", "--quiet", libOrigin, "main"]);
    yield* git(root, ["clone", "--quiet", libOrigin, laptopLib]);
    yield* git(root, ["clone", "--quiet", libOrigin, boxLib]);
    return { laptopLib, boxLib };
  });

const trackLib = (project: Project, lib: string): Project => ({
  ...project,
  trackedFolders: [{ path: lib, name: "lib" }],
});

it.live("a thread does not arrive without the edits in its project's tracked repositories", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const { laptopLib, boxLib } = yield* makeLib(root);

      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        trackLib(projectAt("project:box", boxRepo), boxLib),
      ]);
      const a = yield* makeLaptop(laptopRepo, turns, undefined, undefined, undefined, [
        trackLib(projectAt("project:laptop", laptopRepo), laptopLib),
      ]);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* fileSystem.writeFileString(
        path.join(laptopLib, "lib.ts"),
        "export const lib = 'SIBLING_EDIT';\n",
      );

      const started = yield* Effect.result(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        }),
      );
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      // Either the move is refused, or the sibling's edit reaches a checkout on the box.
      if (moved?.state !== "departed") {
        expect(started._tag).toBe("Failure");
        return;
      }
      const boxFiles = yield* fileSystem.readDirectory(root, { recursive: true });
      const carried = yield* Effect.forEach(
        boxFiles.filter(
          (file) => file.endsWith("lib.ts") && !file.startsWith("laptop") && !file.includes(".git"),
        ),
        (file) => fileSystem.readFileString(path.join(root, file)),
      );
      expect(carried.some((text) => text.includes("SIBLING_EDIT"))).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a worktree thread is held to its own task folder's repositories", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const { laptopLib, boxLib } = yield* makeLib(root);
      // The thread's task folder: a worktree of the project folder and one of the tracked lib.
      const taskRoot = path.join(root, "task");
      const taskApp = path.join(taskRoot, "app");
      const taskLib = path.join(taskRoot, "lib");
      yield* git(laptopRepo, ["worktree", "add", "--quiet", "-b", "t3/task", taskApp]);
      yield* git(laptopLib, ["worktree", "add", "--quiet", "-b", "t3/task", taskLib]);
      const taskFolder: TaskFolder = {
        root: taskRoot,
        projectId: ProjectId.make("project:laptop"),
        projectRoot: laptopRepo,
        anchor: root,
        projectPath: taskApp,
        projectIsWorktree: true,
        repositories: [{ repositoryPath: laptopLib, worktreePath: taskLib, name: "lib" }],
      };

      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        trackLib(projectAt("project:box", boxRepo), boxLib),
      ]);
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        [trackLib(projectAt("project:laptop", laptopRepo), laptopLib)],
        taskFolder,
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, taskApp);
      // Someone else's work in the lib's own checkout is not this thread's to carry.
      yield* fileSystem.writeFileString(path.join(laptopLib, "notes.md"), "unrelated\n");
      yield* fileSystem.writeFileString(
        path.join(taskLib, "lib.ts"),
        "export const lib = 'SIBLING_EDIT';\n",
      );
      const move = a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
      });

      const refused = yield* Effect.flip(move);
      expect(refused.message).toContain("Tracked repository lib has uncommitted changes");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).not.toBe(
        "departed",
      );

      // A stash is saved work, not a change left in the working tree.
      yield* git(taskLib, ["config", "status.showStash", "true"]);
      yield* git(taskLib, ["stash", "push", "--quiet"]);
      yield* move;
      const departed = yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
      expect(departed.thread.handoff?.state).toBe("departed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moved over a limited link stays fenced until its user there adopts it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "auto");
      yield* seedThread(a, laptopRepo);
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("not departed");
      const origin = b.orchestrator
        .getThreadProjection(moved.threadId)
        .pipe(Effect.map((projection) => projection.thread.linkOrigin));
      // The box cannot tell that a person accepted the move, so the link's fence holds.
      const arrived = yield* origin;
      // The thread ran in full access on the laptop; here it gets the most its link allows.
      expect((yield* b.orchestrator.getThreadProjection(moved.threadId)).thread.runtimeMode).toBe(
        "auto",
      );
      expect(arrived?.access).toBe("auto");
      expect(arrived !== undefined && linkOriginIsFenced(arrived)).toBe(true);

      const adopt = b.orchestrator.dispatch({
        type: "thread.link-origin.adopt",
        commandId: CommandId.make("command:adopt"),
        threadId: moved.threadId,
      });
      yield* adopt;
      const adopted = yield* origin;
      expect(adopted).toMatchObject({ access: "auto", adopted: true });
      expect(adopted !== undefined && linkOriginIsFenced(adopted)).toBe(false);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread still held to a limited link cannot be moved on until it is adopted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      // The link onward is broader than the one this thread came in over.
      yield* linkTo(a.links, b, "full-access");
      yield* a.orchestrator.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:create:fenced"),
        threadId,
        projectId: ProjectId.make("project:laptop"),
        title: "Came over a limited link",
        modelSelection,
        runtimeMode: "auto",
        interactionMode: "default",
        branch: null,
        worktreePath: laptopRepo,
        linkOrigin: { sessionId: "session-elsewhere", label: "Elsewhere", access: "auto" },
      });

      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused.message).toContain("limited link");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();

      yield* a.orchestrator.dispatch({
        type: "thread.link-origin.adopt",
        commandId: CommandId.make("command:adopt:fenced"),
        threadId,
      });
      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      expect(moved.state).toBe("departed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each(["checkout blocked"] as const)(
  "a move refused because the %s releases the source thread",
  (_reason) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const a = yield* makeLaptop(laptopRepo, turns);
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, laptopRepo);
        const checkoutParent = path.join(root, "blocked-checkout");
        yield* fileSystem.writeFileString(checkoutParent, "not a directory");
        yield* b.settings.updateSettings({ worktreesDirectory: checkoutParent });

        const failed = yield* a.handoff
          .start({ threadId, environmentId: box.environmentId })
          .pipe(Effect.flip);
        expect(failed.message).toContain("A checkout already sits where this one would go.");
        const here = yield* a.orchestrator.getThreadProjection(threadId);
        expect(here.thread.handoff).toMatchObject({ state: "failed" });
        // Released: the thread takes turns here again.
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:send:after-failure"),
          threadId,
          messageId: MessageId.make("message:after-failure"),
          text: "Keep going here then.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        // Nothing was created on the box.
        expect(
          (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
            shell.title.includes("Flaky"),
          ),
        ).toEqual([]);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a refused retry of a move whose import reply was lost releases the source thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      // A file occupies the box's worktrees directory, so it refuses every import cleanly.
      const checkoutParent = path.join(root, "blocked-checkout");
      yield* fileSystem.writeFileString(checkoutParent, "not a directory");
      yield* b.settings.updateSettings({ worktreesDirectory: checkoutParent });
      // What an earlier attempt whose import reply was lost leaves behind.
      yield* a.orchestrator.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:handoff:fenced"),
        threadId,
        expected: null,
        handoff: {
          state: "departing",
          handoffId: "fenced-move",
          environmentId: box.environmentId,
          label: "Box",
          projectId: ProjectId.make("project:box"),
          confirmingImport: true,
        },
      });

      yield* a.handoff.start_();
      yield* until(a.orchestrator, threadId, ({ thread }) => thread.handoff?.state === "failed");
      expect(
        (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
          shell.title.includes("Flaky"),
        ),
      ).toEqual([]);

      // Dismissing the failure clears it on the thread, so it closes on every client.
      yield* a.handoff.cancel({ threadId, handoffId: "fenced-move" });
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a stalled upload does not block another thread's accepted move", () =>
  Effect.gen(function* () {
    const nativeFetch = yield* FetchHttpClient.Fetch;
    const uploadStarted = Promise.withResolvers<void>();
    let stalled = false;
    const fetch: typeof nativeFetch = (input, init) => {
      if (
        !stalled &&
        new URL(String(input)).pathname.startsWith(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`)
      ) {
        stalled = true;
        uploadStarted.resolve();
        return new Promise((_, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return nativeFetch(input, init);
    };
    yield* Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo, origin, forgeUrl } = yield* makeRepos;
        yield* git(laptopRepo, ["checkout", "-qb", "move-branch"]);
        const healthyRepo = path.join(root, "healthy");
        yield* git(root, ["clone", "--quiet", origin, healthyRepo]);
        yield* git(healthyRepo, ["remote", "set-url", "origin", forgeUrl]);
        yield* git(healthyRepo, ["config", `url.${origin}.insteadOf`, forgeUrl]);
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const healthy = descriptorOf("environment-healthy", "Healthy box");
        const secondServer = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
        const c = yield* serveBox(
          healthyRepo,
          path.join(root, "healthy-state"),
          turns,
          undefined,
          healthy,
        ).pipe(Effect.provideContext(secondServer));
        const releases = yield* Queue.unbounded<void>();
        const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
        yield* linkTo(a.links, b, "full-access");
        yield* linkTo(a.links, c, "full-access");
        yield* a.handoff.start_();

        const acceptDuringTurn = Effect.fnUntraced(function* (
          id: ThreadId,
          environmentId: EnvironmentId,
        ) {
          yield* createThread(a, laptopRepo, id);
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:send:${id}`),
            threadId: id,
            messageId: MessageId.make(`message:${id}`),
            text: "Move this thread after you finish.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          yield* until(a.orchestrator, id, (p) => p.runs.some((run) => run.status === "running"));
          yield* a.handoff.propose(
            {
              environmentId: laptop.environmentId,
              requestNamespace: id,
              thread: {
                threadId: id,
                providerSessionId: id,
                providerInstanceId: modelSelection.instanceId,
              },
              client: undefined,
              capabilities: new Set(["orchestration"]),
              issuedAt: 0,
            },
            { environmentId },
          );
          const { turnItems } = yield* a.orchestrator.getThreadProjection(id);
          const card = turnItems.find((item) => item.type === "handoff_request");
          if (card === undefined) return yield* Effect.die("No move card");
          const move = yield* a.handoff.start({
            threadId: id,
            environmentId,
            projectId: ProjectId.make("project:box"),
            turnItemId: card.id,
          });
          expect(move.state).toBe("pending");
          yield* Queue.offer(releases, undefined);
        });

        yield* acceptDuringTurn(threadId, box.environmentId);
        yield* Effect.promise(() => uploadStarted.promise);
        const second = ThreadId.make("thread:laptop-other");
        yield* acceptDuringTurn(second, healthy.environmentId);
        yield* idle(a.orchestrator, second);
        yield* until(a.orchestrator, second, (p) => p.thread.handoff?.state === "departed").pipe(
          Effect.timeoutOption("10 seconds"),
        );
        const { thread } = yield* a.orchestrator.getThreadProjection(second);
        expect(thread.handoff?.state).toBe("departed");
      }),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  }).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "an agent's move waits for the user to accept and for its turn to end, and a message before then cancels it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        yield* git(boxRepo, ["remote", "remove", "origin"]);
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        // The laptop's turns stay open until the test lets one finish; each
        // release lets exactly one waiting turn end.
        const releases = yield* Queue.unbounded<void>();
        const hold = Queue.take(releases);
        const releaseTurn = Queue.offer(releases, undefined);
        const a = yield* makeLaptop(laptopRepo, turns, hold);
        yield* linkTo(a.links, b, "full-access");
        yield* a.handoff.start_();
        yield* createThread(a, laptopRepo);
        expect(yield* a.handoff.options(threadId)).toMatchObject([
          { environmentId: box.environmentId, projectId: null, projectSelectionRequired: true },
        ]);
        const send = (id: string, text: string) =>
          a.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:send:${id}`),
            threadId,
            messageId: MessageId.make(`message:${id}`),
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
        const handoffState = a.orchestrator
          .getThreadProjection(threadId)
          .pipe(Effect.map((projection) => projection.thread.handoff?.state ?? null));
        // The agent only asks, with a card in its turn; the user answers it in a client.
        const askToMove = a.handoff.propose(
          {
            environmentId: laptop.environmentId,
            requestNamespace: "test",
            thread: {
              threadId,
              providerSessionId: "session",
              providerInstanceId: modelSelection.instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 0,
          },
          {
            environmentId: EnvironmentId.make("unlinked-suggestion"),
            continuationPrompt: "SELF_HANDOFF_CONTINUE: run the e2e suite there.",
          },
        );
        const cards = a.orchestrator
          .getThreadProjection(threadId)
          .pipe(
            Effect.map((projection) =>
              projection.turnItems.flatMap((item) =>
                item.type === "handoff_request"
                  ? [{ id: item.id, status: item.handoffStatus }]
                  : [],
              ),
            ),
          );
        const openCard = cards.pipe(
          Effect.map((all) => all.filter((card) => card.status === "pending")),
          Effect.flatMap((open) =>
            open.length === 1 ? Effect.succeed(open[0]!.id) : Effect.die("not one open card"),
          ),
        );
        const accept = Effect.flatMap(openCard, (turnItemId) =>
          a.handoff.start({
            threadId,
            environmentId: box.environmentId,
            projectId: ProjectId.make("project:box"),
            turnItemId,
          }),
        );
        const runTurn = (id: string, text: string) =>
          send(id, text).pipe(
            Effect.andThen(
              until(a.orchestrator, threadId, (projection) =>
                projection.runs.some((run) => run.status === "running"),
              ),
            ),
          );

        // Mid-turn, the agent asks to move: nothing moves yet.
        yield* runTurn("turn-1", "Wrap up and move this to the box.");
        expect(yield* askToMove).toMatchObject({ environmentId: "unlinked-suggestion" });
        expect(yield* handoffState).toBe(null);
        expect((yield* accept).state).toBe("pending");
        expect((yield* cards).map((card) => card.status)).toEqual(["accepted"]);
        const [accepted] = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.filter(
          (item) => item.type === "handoff_request",
        );
        if (accepted?.runId == null || accepted.nodeId == null) {
          return yield* Effect.die("The accepted card lost its run or node.");
        }
        const lateDecline = yield* Effect.flip(
          a.orchestrator.dispatch({
            type: "handoff_request.record",
            commandId: CommandId.make("command:handoff:late-decline"),
            threadId,
            runId: accepted.runId,
            nodeId: accepted.nodeId,
            turnItemId: accepted.id,
            handoffStatus: "declined",
          }),
        );
        expect(lateDecline).toMatchObject({
          cause: "This request to move the thread was already answered.",
        });
        // An agent the user works through steers the same turn before it ends:
        // new instructions win.
        yield* until(a.orchestrator, threadId, (projection) =>
          projection.providerTurns.some((turn) => turn.status === "running"),
        );
        const running = (yield* a.orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "running",
        );
        if (running === undefined) return yield* Effect.die("no running turn");
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "web",
          commandId: CommandId.make("command:send:steer"),
          threadId,
          messageId: MessageId.make("message:steer"),
          text: "Actually, stay here.",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: running.id },
        });
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff === undefined,
        );
        yield* idle(a.orchestrator, threadId);
        expect(yield* handoffState).toBe(null);

        // A message queued behind the turn calls the move off too, and then gets its turn.
        yield* runTurn("turn-queued", "Ask once more.");
        yield* askToMove;
        expect((yield* accept).state).toBe("pending");
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:send:queued"),
          threadId,
          messageId: MessageId.make("message:queued"),
          text: "Do this here instead.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) =>
            projection.thread.handoff === undefined &&
            projection.runs.some(
              (run) => run.userMessageId === "message:queued" && run.status === "running",
            ),
        );
        yield* releaseTurn;
        yield* idle(a.orchestrator, threadId);

        // Declined, the thread stays and the card cannot be answered again. A newer ask
        // replaces one still open.
        yield* runTurn("turn-2", "Ask again.");
        yield* askToMove;
        const declined = yield* openCard;
        yield* a.handoff.cancel({ threadId, turnItemId: declined });
        const rejectedMove = yield* Effect.flip(
          a.orchestrator.dispatch({
            type: "thread.handoff.update",
            commandId: CommandId.make("command:handoff:declined"),
            threadId,
            expected: null,
            handoff: {
              state: "pending",
              handoffId: "declined-move",
              environmentId: box.environmentId,
              label: "Box",
              projectId: ProjectId.make("project:box"),
              acceptedAt: "2026-01-01T00:00:00.000Z",
            },
            acceptRequestId: declined,
          }),
        );
        expect(rejectedMove).toMatchObject({
          cause: "This request to move the thread was already answered.",
        });
        expect(yield* handoffState).toBe(null);
        expect(
          yield* Effect.flip(a.handoff.cancel({ threadId, turnItemId: declined })),
        ).toMatchObject({ reason: "refused" });
        yield* askToMove;
        yield* askToMove;
        expect((yield* cards).map((card) => card.status)).toEqual([
          "accepted",
          "accepted",
          "declined",
          "cancelled",
          "pending",
        ]);
        // An unanswered ask moves nothing and holds nothing up: the thread still takes turns.
        yield* releaseTurn;
        yield* idle(a.orchestrator, threadId);
        expect(yield* handoffState).toBe(null);
        yield* runTurn("turn-3", "Now move it.");
        // Accepted with nothing after it: it moves once the turn ends.
        expect((yield* accept).state).toBe("pending");
        // Settling it while the turn still runs, as a restart's sweep does, leaves it waiting.
        yield* a.handoff.settle(threadId);
        expect(yield* handoffState).toBe("pending");
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff?.state === "departed",
        );
        const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
        if (moved?.state !== "departed") return yield* Effect.die("not departed");
        yield* idle(b.orchestrator, moved.threadId);
        // The box's first turn is the agent's own continuation.
        expect((yield* Ref.get(turns)).at(-1)?.text).toContain("SELF_HANDOFF_CONTINUE");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

/** The user's next message, picked to move the thread with it. */
const movingMessage = (text: string) => ({
  messageId: MessageId.make(`message:moving:${text.slice(0, 12)}`),
  text,
  attachments: [],
});

it.live.each([0, 2])(
  "an idle thread moves with the user's message, which runs there as theirs once after %i lost import replies",
  (lost) =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), boxTurns);
        const a = yield* makeLaptop(laptopRepo, laptopTurns, undefined, yield* Ref.make(lost));
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, laptopRepo);

        const start = a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          message: movingMessage("BOX_MESSAGE: run the e2e suite on the box."),
        });
        if (lost > 0) {
          yield* Effect.flip(start);
          // Uncertain: the message stays with the move, not back with the user.
          const before = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
          expect(before).toMatchObject({
            state: "departing",
            message: { text: "BOX_MESSAGE: run the e2e suite on the box." },
          });
          yield* a.handoff.settle(threadId);
        } else {
          yield* start;
        }
        const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
        if (moved?.state !== "departed") return expect.fail(`not departed: ${moved?.state}`);

        const there = yield* idle(b.orchestrator, moved.threadId);
        const userMessages = there.messages.filter((message) => message.role === "user");
        // The move's divider, then the user's message as theirs, run once.
        expect(userMessages.at(-2)?.linkedSender?.threadId).toBe(threadId);
        expect(userMessages.at(-1)).toMatchObject({
          createdBy: "user",
          text: "BOX_MESSAGE: run the e2e suite on the box.",
        });
        expect(userMessages.at(-1)?.linkedSender).toBeUndefined();
        expect(there.runs).toHaveLength(1);
        const turns = yield* Ref.get(boxTurns);
        expect(turns).toHaveLength(1);
        expect(turns[0]?.text).toContain("LAPTOP_QUESTION");
        expect(turns[0]?.text).toContain("BOX_MESSAGE");
        expect(turns[0]?.text).not.toContain("Continue where it left off.");
        // Nothing of it ran on the laptop.
        expect((yield* Ref.get(laptopTurns)).map((turn) => turn.text).join()).not.toContain(
          "BOX_MESSAGE",
        );
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a message sent mid-turn waits for the turn and the queue ahead, and refuses every later send",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), boxTurns);
        const releases = yield* Queue.unbounded<void>();
        const releaseTurn = Queue.offer(releases, undefined);
        const a = yield* makeLaptop(laptopRepo, laptopTurns, Queue.take(releases));
        yield* linkTo(a.links, b, "full-access");
        yield* a.handoff.start_();
        yield* createThread(a, laptopRepo);
        const send = (id: string, text: string, mode: "start" | "queue" = "start") =>
          a.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:send:${id}`),
            threadId,
            messageId: MessageId.make(`message:${id}`),
            text,
            attachments: [],
            dispatchMode:
              mode === "start" ? { type: "start_immediately" } : { type: "queue_after_active" },
          });
        const running = (id: string) =>
          until(a.orchestrator, threadId, (projection) =>
            projection.runs.some(
              (run) => run.userMessageId === `message:${id}` && run.status === "running",
            ),
          );

        yield* send("turn-1", "LAPTOP_FIRST: start here.");
        yield* running("turn-1");
        yield* send("ahead", "LAPTOP_AHEAD: one more here first.", "queue");
        const pending = yield* a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
          message: movingMessage("BOX_AFTER: now carry on there."),
        });
        expect(pending).toMatchObject({
          state: "pending",
          message: { text: "BOX_AFTER: now carry on there." },
        });

        // Nothing goes after it: the user, an agent and a scheduled task are all refused.
        const refused = yield* Effect.flip(send("late", "Also do this.", "queue"));
        expect(refused.message).toBe("Moving to Box after this turn.");
        const agent = yield* Effect.flip(
          a.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make("command:send:agent-late"),
            threadId,
            messageId: MessageId.make("message:agent-late"),
            text: "From another agent.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        expect(agent.message).toBe("Moving to Box after this turn.");
        const scheduled = yield* Effect.flip(
          a.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "mcp",
            scheduledTaskId: ScheduledTaskId.make("scheduled-task:nightly"),
            commandId: CommandId.make("command:send:scheduled-late"),
            threadId,
            messageId: MessageId.make("message:scheduled-late"),
            text: "Nightly check.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        expect(scheduled.message).toBe("Moving to Box after this turn.");
        // What finishes work already in the thread still lands, such as the provider's own
        // follow-up to its turn.
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "provider",
          commandId: CommandId.make("command:send:provider-followup"),
          threadId,
          messageId: MessageId.make("message:provider-followup"),
          text: "LAPTOP_FOLLOWUP: finish the turn's work.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });

        // The turn ends; the queued messages ahead still run here.
        yield* releaseTurn;
        yield* running("ahead");
        expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
          "pending",
        );
        yield* releaseTurn;
        yield* running("provider-followup");
        // Then the thread moves, and the message runs there.
        yield* releaseTurn;
        const moved = (yield* until(
          a.orchestrator,
          threadId,
          ({ thread }) => thread.handoff?.state === "departed",
        )).thread.handoff;
        if (moved?.state !== "departed") return expect.fail("not departed");
        yield* idle(b.orchestrator, moved.threadId);
        expect((yield* Ref.get(boxTurns)).map((turn) => turn.text).join()).toContain("BOX_AFTER");
        expect((yield* Ref.get(laptopTurns)).map((turn) => turn.text).join()).toContain(
          "LAPTOP_AHEAD",
        );
        expect((yield* Ref.get(laptopTurns)).map((turn) => turn.text).join()).toContain(
          "LAPTOP_FOLLOWUP",
        );
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("Stop holds a move with a message, Resume sends it, and removing it keeps the thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const releases = yield* Queue.unbounded<void>();
      const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
      yield* linkTo(a.links, b, "full-access");
      yield* a.handoff.start_();
      yield* createThread(a, laptopRepo);
      const runTurn = (id: string) =>
        a.orchestrator
          .dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:send:${id}`),
            threadId,
            messageId: MessageId.make(`message:${id}`),
            text: `LAPTOP ${id}`,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          })
          .pipe(
            Effect.andThen(
              until(a.orchestrator, threadId, (projection) =>
                projection.runs.some(
                  (run) => run.userMessageId === `message:${id}` && run.status === "running",
                ),
              ),
            ),
          );
      const moveWith = (text: string) =>
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
          message: movingMessage(text),
        });
      const handoff = a.orchestrator
        .getThreadProjection(threadId)
        .pipe(Effect.map((projection) => projection.thread.handoff));

      // Removed while it waits: the thread stays and takes messages again. A device still
      // showing an older move cannot remove this one.
      yield* runTurn("turn-1");
      const removed = yield* moveWith("REMOVED: never sent.");
      const stale = yield* Effect.flip(a.handoff.cancel({ threadId, handoffId: "older-move" }));
      expect(stale.message).toContain("This thread's move changed. Try again.");
      // Saying a failed move's message was taken back never ends the move waiting now.
      const messageId = removed.state === "pending" ? removed.message?.messageId : undefined;
      const acks = yield* Effect.forEach([{ handoffId: removed.handoffId }, {}], (ack) =>
        Effect.flip(a.handoff.cancel({ threadId, messageId, ...ack })),
      );
      expect(acks.map((error) => error.message)).toEqual([
        "This thread's move changed.",
        "This thread's move changed.",
      ]);
      expect(yield* handoff).toMatchObject({ state: "pending", handoffId: removed.handoffId });
      yield* a.handoff.cancel({ threadId, handoffId: removed.handoffId });
      expect(yield* handoff).toBeUndefined();
      yield* Queue.offer(releases, undefined);
      yield* idle(a.orchestrator, threadId);

      // Stop holds it with the queue; the thread stays here until Resume.
      yield* runTurn("turn-2");
      yield* moveWith("HELD: send after resume.");
      yield* a.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:stop"),
        threadId,
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.every((run) => run.status !== "running"),
      );
      yield* a.handoff.settle(threadId);
      const held = yield* handoff;
      expect(held).toMatchObject({ state: "pending", held: true });
      if (held?.state !== "pending") return expect.fail("not pending");
      // A departure read before the Stop landed is refused, under the id the move's own
      // departure uses, so Resume must still be able to depart it.
      const { held: _held, ...unheld } = held;
      const refusedDeparture = yield* a.orchestrator
        .dispatch({
          type: "thread.handoff.update",
          commandId: CommandId.make(`command:handoff:${threadId}:${held.handoffId}:departing`),
          threadId,
          expected: "pending",
          handoff: { ...unheld, state: "departing" },
        })
        .pipe(Effect.flip);
      expect(refusedDeparture).toMatchObject({ cause: "Stop is holding this move." });
      expect(yield* handoff).toMatchObject({ state: "pending", held: true });
      yield* a.orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("command:resume"),
        threadId,
      });
      const moved = (yield* until(
        a.orchestrator,
        threadId,
        ({ thread }) => thread.handoff?.state === "departed",
      )).thread.handoff;
      if (moved?.state !== "departed") return expect.fail("not departed");
      yield* Queue.offer(releases, undefined);
      yield* idle(b.orchestrator, moved.threadId);
      const sent = (yield* Ref.get(turns)).map((turn) => turn.text).join();
      expect(sent).toContain("HELD");
      expect(sent).not.toContain("REMOVED");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move that fails cleanly returns its message to the user", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      // A file occupies the box's worktrees directory, so the import is refused cleanly.
      const checkoutParent = path.join(root, "blocked-checkout");
      yield* fileSystem.writeFileString(checkoutParent, "not a directory");
      yield* b.settings.updateSettings({ worktreesDirectory: checkoutParent });

      yield* Effect.flip(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          message: movingMessage("RETURNED: run it there."),
        }),
      );
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "failed",
        projectId: "project:box",
        message: { text: "RETURNED: run it there." },
      });
      expect((yield* Ref.get(turns)).map((turn) => turn.text).join()).not.toContain("RETURNED");

      // A message sent here meanwhile, from a client that never showed the move, keeps it.
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:after-failed-move"),
        threadId,
        messageId: MessageId.make("message:after-failed-move"),
        text: "LAPTOP_AGAIN: fine, do it here.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const failed = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      if (failed?.state !== "failed" || failed.message === undefined) {
        return expect.fail("the failed move no longer holds its message");
      }
      expect(failed.projectId).toBe("project:box");

      // A move without a message would delete the one nobody has taken back yet.
      const plainMove = yield* Effect.flip(
        a.handoff.start({ threadId, environmentId: box.environmentId }),
      );
      expect(plainMove.message).toBe(
        "This thread has a message that was not sent. Open it on desktop or web to get it back, then move it.",
      );
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toEqual(failed);

      // Only the client that took this move's message back lets it go.
      const taken = { threadId, handoffId: failed.handoffId, messageId: failed.message.messageId };
      const refusals = yield* Effect.forEach(
        [
          { ...taken, handoffId: "older-move" },
          { ...taken, messageId: MessageId.make("other") },
        ],
        (ack) => Effect.flip(a.handoff.cancel(ack)),
      );
      expect(refusals.map((error) => error.message)).toEqual([
        "This thread's move changed.",
        "That message is not the one this move carried.",
      ]);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toEqual(failed);
      yield* a.handoff.cancel(taken);
      // It still says it carried a message, so every client retries it by sending.
      const { message: _message, projectId: _projectId, ...rest } = failed;
      const kept = { ...rest, messageReturned: true };
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toEqual(kept);
      // Every client reads the marker from the shell, not the thread's own projection.
      const shell = (yield* a.orchestrator.getShellSnapshot()).threads.find(
        (candidate) => candidate.id === threadId,
      );
      expect(shell?.handoff).toMatchObject({ state: "failed", messageReturned: true });
      expect(shell?.handoff).not.toHaveProperty("message");
      // Another device that took it back too changes nothing.
      yield* a.handoff.cancel(taken);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toEqual(kept);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a machine too old to run a moved message is refused before anything moves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(
        boxRepo,
        path.join(root, "box-state"),
        turns,
        undefined,
        descriptorOf("environment-box", "Box"),
      );
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);

      const [option] = yield* a.handoff.options(threadId);
      expect(option?.moveWithMessage).toBeUndefined();
      const refused = yield* Effect.flip(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          message: movingMessage("TOO_OLD: run it there."),
        }),
      );
      expect(refused.message).toBe("Update mTalk on Box to move a thread with a message.");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a machine the move cannot reach now says so, not that it is too old", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const unreachable = new PeerLinkError({
        reason: "unreachable",
        message: "Box did not answer.",
      });
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        unreachable,
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);

      const [option] = yield* a.handoff.options(threadId);
      expect(option).toMatchObject({ reason: "Box did not answer." });
      expect(option?.moveWithMessage).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a carried attachment and the draft's model arrive with the message", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      // Uploaded on the laptop as the composer does, then sent with the move.
      const upload = createPendingAttachmentId(".txt");
      yield* fileSystem.makeDirectory(a.config.attachmentsDir, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(a.config.attachmentsDir, `${upload}.txt`),
        "the failing log",
      );
      const picked = { ...modelSelection, model: "gpt-5.5" };

      yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        message: {
          ...movingMessage("WITH_FILE: read the log there."),
          attachments: [
            {
              type: "file",
              id: ChatAttachmentId.make(upload),
              name: "log.txt",
              mimeType: "text/plain",
              sizeBytes: 15,
            },
          ],
          modelSelection: picked,
        },
      });
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      if (moved?.state !== "departed") return expect.fail(`not departed: ${moved?.state}`);
      const there = yield* idle(b.orchestrator, moved.threadId);
      expect(there.thread.modelSelection.model).toBe("gpt-5.5");
      const sent = there.messages.find((message) => message.text.includes("WITH_FILE"));
      expect(sent?.attachments).toHaveLength(1);
      expect(sent?.attachments[0]).toMatchObject({ type: "file", name: "log.txt", sizeBytes: 15 });
      // It is the box's own copy now, not the laptop's upload.
      expect(sent?.attachments[0]?.id).not.toBe(upload);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move refuses a message it cannot carry, before anything moves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      const refusal = (input: Parameters<typeof a.handoff.start>[0]) =>
        a.handoff.start(input).pipe(
          Effect.flip,
          Effect.map((error) => error.message),
        );
      const to = { environmentId: box.environmentId };

      expect(
        yield* refusal({
          threadId,
          ...to,
          turnItemId: TurnItemId.make("turn-item:asked"),
          message: movingMessage("ANSWERS: an agent's request."),
        }),
      ).toBe("A move that answers an agent's request carries no message.");
      expect(yield* refusal({ threadId, ...to, message: movingMessage("   ") })).toBe(
        "Write a message to move the thread with.",
      );
      expect(yield* refusal({ threadId, ...to, message: movingMessage(" /logout ") })).toBe(
        "Send /logout on the machine whose provider it signs out.",
      );
      // A file already stored for a thread is that thread's, and the move would delete it.
      expect(
        yield* refusal({
          threadId,
          ...to,
          message: {
            ...movingMessage("STORED: read this there."),
            attachments: [
              {
                type: "file",
                id: ChatAttachmentId.make(createAttachmentId(threadId, ".txt") ?? ""),
                name: "log.txt",
                mimeType: "text/plain",
                sizeBytes: 15,
              },
            ],
          },
        }),
      ).toBe("A moved message accepts only pending attachment uploads.");
      const sideChat = ThreadId.make("thread:laptop-login:side");
      yield* a.orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("command:side-chat"),
        sourceThreadId: threadId,
        targetThreadId: sideChat,
        sourcePoint: { type: "latest_stable" },
        sideChat: true,
        createdBy: "user",
        creationSource: "web",
      });
      expect(
        yield* refusal({
          threadId: sideChat,
          ...to,
          message: movingMessage("SIDE: run it there."),
        }),
      ).toBe("Subagent threads and side chats stay with their parent thread.");
      const subagent = ThreadId.make("thread:laptop-login:subagent");
      const parent = (yield* a.orchestrator.getThreadProjection(threadId)).thread;
      yield* a.sink.write({
        events: [
          {
            id: EventId.make(`${subagent}:created`),
            type: "thread.created",
            threadId: subagent,
            occurredAt: yield* DateTime.now,
            payload: {
              ...parent,
              id: subagent,
              creationSource: "provider",
              lineage: {
                parentThreadId: threadId,
                rootThreadId: threadId,
                relationshipToParent: "subagent",
              },
            },
          },
        ],
      });
      expect(
        yield* refusal({
          threadId: subagent,
          ...to,
          message: movingMessage("SUBAGENT: run it there."),
        }),
      ).toBe("Subagent threads and side chats stay with their parent thread.");

      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();
      expect((yield* a.orchestrator.getThreadProjection(subagent)).thread.handoff).toBeUndefined();
      expect((yield* Ref.get(turns)).map((turn) => turn.text).join()).not.toMatch(
        /ANSWERS|SIDE|SUBAGENT|STORED|logout/,
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a queued move re-checks the other machine when it departs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const releases = yield* Queue.unbounded<void>();
      const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
      yield* linkTo(a.links, b, "full-access");
      yield* a.handoff.start_();
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:turn-1"),
        threadId,
        messageId: MessageId.make("message:turn-1"),
        text: "LAPTOP_FIRST: start here.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
        message: movingMessage("DOWNGRADED: run it there."),
      });

      // The box went back to a version that cannot run a moved message while the turn ran.
      yield* Ref.set(b.descriptor, descriptorOf("environment-box", "Box"));
      yield* Queue.offer(releases, undefined);
      const failed = (yield* until(
        a.orchestrator,
        threadId,
        ({ thread }) => thread.handoff?.state === "failed",
      )).thread.handoff;
      expect(failed).toMatchObject({
        state: "failed",
        lastError: "Update mTalk on Box to move a thread with a message.",
        message: { text: "DOWNGRADED: run it there." },
      });
      expect((yield* Ref.get(turns)).map((turn) => turn.text).join()).not.toContain("DOWNGRADED");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a refused move deletes the thread's copies of the files its message carried", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      // Armed once: after the files are claimed, another device records its own move first.
      const otherDevice = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        Effect.flatten(Ref.getAndSet(otherDevice, Effect.void)),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:turn-1"),
        threadId,
        messageId: MessageId.make("message:turn-1"),
        text: "LAPTOP_FIRST: start here.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* idle(a.orchestrator, threadId);
      const upload = createPendingAttachmentId(".txt");
      yield* fileSystem.makeDirectory(a.config.attachmentsDir, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(a.config.attachmentsDir, `${upload}.txt`),
        "the failing log",
      );
      yield* Ref.set(
        otherDevice,
        a.orchestrator
          .dispatch({
            type: "thread.handoff.update",
            commandId: CommandId.make("command:other-device-move"),
            threadId,
            expected: null,
            handoff: {
              state: "pending",
              handoffId: "other-device",
              environmentId: box.environmentId,
              label: "Box",
              projectId: ProjectId.make("project:box"),
              held: true,
              message: movingMessage("OTHER_DEVICE: run it there."),
            },
          })
          .pipe(Effect.asVoid, Effect.orDie),
      );
      yield* Effect.flip(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
          message: {
            ...movingMessage("REFUSED: read the log there."),
            attachments: [
              {
                type: "file",
                id: ChatAttachmentId.make(upload),
                name: "log.txt",
                mimeType: "text/plain",
                sizeBytes: 15,
              },
            ],
          },
        }),
      );
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        handoffId: "other-device",
      });
      // Only the upload is left, for the user to send again.
      expect(yield* fileSystem.readDirectory(a.config.attachmentsDir)).toEqual([`${upload}.txt`]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  { during: "after the turn", task: { taskId: "background-subagent", kind: "subagent" as const } },
  {
    during: "on an idle thread",
    task: { taskId: "sleep-25", kind: "command" as const, awaited: true as const },
  },
])(
  "a move with a message waits for the work the thread waits on $during, then departs",
  ({ during, task }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const releases = yield* Queue.unbounded<void>();
        const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
        yield* linkTo(a.links, b, "full-access");
        // The test provider clears background work as its turn ends, so the follower runs
        // only where the work starts after the turn; elsewhere the test settles as it would.
        const following = during === "on an idle thread";
        if (following) yield* a.handoff.start_();
        yield* createThread(a, laptopRepo);
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:send:turn-1"),
          threadId,
          messageId: MessageId.make("message:turn-1"),
          text: "LAPTOP_FIRST: start the work.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const running = yield* until(a.orchestrator, threadId, (projection) =>
          projection.runs.some((run) => run.status === "running"),
        );
        const providerThread = running.providerThreads[0];
        if (providerThread === undefined) return expect.fail("no provider thread");
        const backgroundWork = (tasks: ReadonlyArray<typeof task>, id: string) =>
          DateTime.now.pipe(
            Effect.flatMap((occurredAt) =>
              a.sink.write({
                events: [
                  {
                    id: EventId.make(`${threadId}:${id}`),
                    type: "provider-thread.updated",
                    threadId,
                    occurredAt,
                    payload: { ...providerThread, pendingBackgroundTasks: tasks },
                  },
                ],
              }),
            ),
          );
        const move = () =>
          a.handoff.start({
            threadId,
            environmentId: box.environmentId,
            projectId: ProjectId.make("project:box"),
            message: movingMessage("AFTER_WORK: run it there."),
          });
        const handoff = a.orchestrator
          .getThreadProjection(threadId)
          .pipe(Effect.map((projection) => projection.thread.handoff));
        if (during === "after the turn") {
          expect((yield* move()).state).toBe("pending");
          yield* Queue.offer(releases, undefined);
          yield* idle(a.orchestrator, threadId);
          // The turn ended and left the work running.
          yield* backgroundWork([task], "work-started");
        } else {
          yield* Queue.offer(releases, undefined);
          yield* idle(a.orchestrator, threadId);
          yield* backgroundWork([task], "work-started");
          expect((yield* move()).state).toBe("pending");
        }
        yield* a.handoff.settle(threadId);
        expect(yield* handoff).toMatchObject({
          state: "pending",
          message: { text: "AFTER_WORK: run it there." },
        });
        expect((yield* Ref.get(turns)).map((turn) => turn.text).join()).not.toContain("AFTER_WORK");
        // The work ends without a turn of its own: the move leaves then.
        yield* backgroundWork([], "work-ended");
        if (!following) yield* a.handoff.settle(threadId);
        const moved = (yield* until(
          a.orchestrator,
          threadId,
          ({ thread }) => thread.handoff?.state === "departed",
        )).thread.handoff;
        if (moved?.state !== "departed") return expect.fail("not departed");
        yield* Queue.offer(releases, undefined);
        yield* idle(b.orchestrator, moved.threadId);
        expect((yield* Ref.get(turns)).map((turn) => turn.text).join()).toContain("AFTER_WORK");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move with a message does not wait for a command the agent left running", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:turn-1"),
        threadId,
        messageId: MessageId.make("message:turn-1"),
        text: "LAPTOP_FIRST: start the dev server.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const ended = yield* idle(a.orchestrator, threadId);
      const providerThread = ended.providerThreads[0];
      if (providerThread === undefined) return expect.fail("no provider thread");
      // A dev server the agent does not resume from: the thread is not Waiting on it.
      yield* a.sink.write({
        events: [
          {
            id: EventId.make(`${threadId}:dev-server`),
            type: "provider-thread.updated",
            threadId,
            occurredAt: yield* DateTime.now,
            payload: {
              ...providerThread,
              pendingBackgroundTasks: [{ taskId: "dev-server", kind: "command" }],
            },
          },
        ],
      });
      const moved = yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
        message: movingMessage("NOW: run it there."),
      });
      expect(moved.state).toBe("departed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move's late failure never replaces a newer move", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const releases = yield* Queue.unbounded<void>();
      // Armed once: while settle reads the first move, the user replaces it with a newer one.
      const replaceMove = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        Queue.take(releases),
        undefined,
        undefined,
        undefined,
        undefined,
        Effect.flatten(Ref.getAndSet(replaceMove, Effect.void)),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:turn-1"),
        threadId,
        messageId: MessageId.make("message:turn-1"),
        text: "LAPTOP_FIRST: start a subagent.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const running = yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      const first = yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
        message: movingMessage("FIRST_MOVE: run it there."),
      });
      if (first.state !== "pending") return expect.fail("not pending");
      yield* Queue.offer(releases, undefined);
      const ended = yield* idle(a.orchestrator, threadId);
      const providerThread = ended.providerThreads[0] ?? running.providerThreads[0];
      if (providerThread === undefined) return expect.fail("no provider thread");
      yield* a.sink.write({
        events: [
          {
            id: EventId.make(`${threadId}:background-subagent`),
            type: "provider-thread.updated",
            threadId,
            occurredAt: yield* DateTime.now,
            payload: {
              ...providerThread,
              pendingBackgroundTasks: [{ taskId: "background-subagent", kind: "subagent" }],
            },
          },
        ],
      });
      const newer = {
        ...first,
        handoffId: "newer-move",
        message: { ...first.message!, text: "NEWER_MOVE: this one stays." },
      };
      yield* Ref.set(
        replaceMove,
        a.orchestrator
          .dispatch({
            type: "thread.handoff.update",
            commandId: CommandId.make("command:replace-move"),
            threadId,
            expected: "pending",
            handoff: newer,
          })
          .pipe(Effect.asVoid, Effect.orDie),
      );
      yield* a.handoff.settle(threadId);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "pending",
        handoffId: "newer-move",
        message: { text: "NEWER_MOVE: this one stays." },
      });
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a departure refused while a turn runs departs once the turn ends", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const releases = yield* Queue.unbounded<void>();
      const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:turn-1"),
        threadId,
        messageId: MessageId.make("message:turn-1"),
        text: "LAPTOP_FIRST: start here.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      const pending = yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
        message: {
          ...movingMessage("BOX_LATER: carry on there."),
          // Only the server marks a message as a guest's; the move does not keep a claim to it.
          context: {
            version: 1,
            records: [],
            guest: {
              guestMessageId: GuestMessageId.make("guest-message-1"),
              name: "Guest",
              text: "Just say hi.",
            },
          },
        },
      });
      if (pending.state !== "pending") return expect.fail("not pending");
      expect(pending.message?.context?.guest).toBeUndefined();
      // A departure read before the turn's follow-up queued is refused under the move's own id.
      const { acceptedAt: _accepted, held: _held, ...moving } = pending;
      const refused = yield* a.orchestrator
        .dispatch({
          type: "thread.handoff.update",
          commandId: CommandId.make(`command:handoff:${threadId}:${pending.handoffId}:departing`),
          threadId,
          expected: "pending",
          expectedHandoffId: pending.handoffId,
          handoff: { ...moving, state: "departing" },
        })
        .pipe(Effect.flip);
      expect(refused).toMatchObject({
        cause: "A thread moves only while no turn runs or waits on it.",
      });
      yield* Queue.offer(releases, undefined);
      yield* idle(a.orchestrator, threadId);
      yield* a.handoff.settle(threadId);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "departed",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move accepted while startup recovery runs departs when its turn ends", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      yield* git(boxRepo, ["remote", "remove", "origin"]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const turnEnds = yield* Deferred.make<void>();
      // The startup sweep stops once it has seen the turn still running.
      const sweepSawTurn = yield* Deferred.make<void>();
      const sweepResumes = yield* Deferred.make<void>();
      const pauseSweep = yield* Ref.make(false);
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        Deferred.await(turnEnds),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        Ref.getAndSet(pauseSweep, false).pipe(
          Effect.flatMap((pause) =>
            pause
              ? Deferred.succeed(sweepSawTurn, undefined).pipe(
                  Effect.andThen(Deferred.await(sweepResumes)),
                )
              : Effect.void,
          ),
        ),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:startup"),
        threadId,
        messageId: MessageId.make("message:startup"),
        text: "Move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { environmentId: box.environmentId, continuationPrompt: "SELF_HANDOFF_CONTINUE" },
      );
      const card = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.find(
        (item) => item.type === "handoff_request",
      );
      if (card === undefined) return yield* Effect.die("no card");
      const accepted = yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
        turnItemId: card.id,
      });
      expect(accepted.state).toBe("pending");

      yield* Ref.set(pauseSweep, true);
      // The turn ends after the sweep looked and before the server watches turns end.
      yield* a.handoff.start_();
      yield* Deferred.await(sweepSawTurn);
      yield* Deferred.succeed(turnEnds, undefined);
      // Its checkpoint lands too: that settles the run once more, and a watcher would see it.
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.every((run) => run.checkpointId != null),
      );
      yield* Deferred.succeed(sweepResumes, undefined);
      yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "auto-clones a missing repo non-blockingly for a Plan-mode thread, preserves Plan mode, and enforces client and link gates",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const httpsRemote = "https://github.com/acme/demo.git";
        yield* git(laptopRepo, ["remote", "set-url", "origin", httpsRemote]);
        yield* git(boxRepo, ["remote", "set-url", "origin", httpsRemote]);
        // Add an unpushed commit and dirty file on laptop.
        yield* fileSystem.writeFileString(path.join(laptopRepo, "feature.txt"), "unpushed\n");
        yield* git(laptopRepo, ["add", "feature.txt"]);
        yield* git(laptopRepo, ["commit", "-m", "Add feature"]);
        yield* fileSystem.writeFileString(path.join(laptopRepo, "dirty.txt"), "wip\n");

        const boxProjects: Array<Project> = [];
        const cloneFinished = yield* Deferred.make<void>();
        const cloneStarted = yield* Deferred.make<void>();
        const clonedProjectId = ProjectId.make("project:box-cloned");
        let ensureCalls = 0;
        const pollFlags: Array<boolean | undefined> = [];

        const fleetLayer = layerFleet({
          previewCloneDestination: () =>
            Effect.succeed({
              destinationPath: boxRepo,
              displayPath: "~/mTalk/demo",
            }),
          ensureRepo: (input) =>
            Effect.gen(function* () {
              ensureCalls += 1;
              pollFlags.push(input.poll);
              if (ensureCalls === 1) {
                yield* Deferred.succeed(cloneStarted, undefined);
                return {
                  status: "cloning" as const,
                  repository: input.repository,
                  projectId: clonedProjectId,
                  workspaceRoot: boxRepo,
                  title: "demo",
                };
              }
              const done = yield* Deferred.isDone(cloneFinished);
              if (!done) {
                return {
                  status: "cloning" as const,
                  repository: input.repository,
                  projectId: clonedProjectId,
                  workspaceRoot: boxRepo,
                  title: "demo",
                };
              }
              if (boxProjects.length === 0) {
                boxProjects.push(projectAt(clonedProjectId, boxRepo));
              }
              return {
                status: "already_present" as const,
                repository: input.repository,
                projectId: clonedProjectId,
                workspaceRoot: boxRepo,
                title: "demo",
              };
            }),
        });

        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(
          boxRepo,
          path.join(root, "box-state"),
          turns,
          boxProjects,
          box,
          undefined,
          fleetLayer,
        );
        const a = yield* makeLaptop(laptopRepo, turns);
        yield* linkTo(a.links, b, "full-access");
        yield* createThread(a, laptopRepo);
        // Put the thread into Plan mode before handoff (D2).
        yield* a.orchestrator.dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make("command:plan-mode"),
          threadId,
          interactionMode: "plan",
        });

        // Operate-only client (canAutoClone: false) does not get autoClone.
        const restrictedOpts = yield* a.handoff.optionsWithContext(threadId, {
          canAutoClone: false,
        });
        expect(restrictedOpts.options[0]?.autoClone).toBeUndefined();
        expect(
          yield* a.handoff
            .start(
              { threadId, environmentId: box.environmentId, autoClone: true },
              { canAutoClone: false },
            )
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "refused" });

        // Authorized client sees autoClone preview and starts non-blockingly.
        const opts = yield* a.handoff.optionsWithContext(threadId, { canAutoClone: true });
        expect(opts.options[0]?.autoClone).toMatchObject({
          displayPath: "~/mTalk/demo",
          remoteUrl: httpsRemote,
        });
        const started = yield* a.handoff.start(
          { threadId, environmentId: box.environmentId, autoClone: true },
          { canAutoClone: true },
        );
        expect(started).toMatchObject({ state: "departing", phase: "cloning" });
        yield* Deferred.await(cloneStarted);

        // Complete the clone and wait for the thread to land on Box.
        yield* Deferred.succeed(cloneFinished, undefined);
        const landed = yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff?.state === "departed",
        );
        if (landed.thread.handoff?.state !== "departed")
          return yield* Effect.die("expected departed");
        const boxThread = yield* b.orchestrator.getThreadProjection(landed.thread.handoff.threadId);
        expect(boxThread.thread.projectId).toBe(clonedProjectId);
        // Plan mode is preserved on target even though auto-clone ran over full-access link.
        expect(boxThread.thread.interactionMode).toBe("plan");
        expect(
          yield* fileSystem.readFileString(
            path.join(boxThread.thread.worktreePath!, "feature.txt"),
          ),
        ).toBe("unpushed\n");
        expect(
          yield* fileSystem.readFileString(path.join(boxThread.thread.worktreePath!, "dirty.txt")),
        ).toBe("wip\n");
        expect(pollFlags.length).toBeGreaterThanOrEqual(2);
        expect(pollFlags[0]).toBeUndefined();
        expect(pollFlags.slice(1).every((flag) => flag === true)).toBe(true);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "joins an in-progress clone whose repository identity already resolved instead of failing at import",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const httpsRemote = "https://github.com/acme/joining.git";
        yield* git(laptopRepo, ["remote", "set-url", "origin", httpsRemote]);
        yield* git(boxRepo, ["remote", "set-url", "origin", httpsRemote]);

        const runningProjectId = ProjectId.make("project:box-running-clone");
        // Target already has an active project whose git identity resolved while clone is running.
        const boxProjects: Array<Project> = [projectAt(runningProjectId, boxRepo)];
        let cloneRunning = true;
        const cloneJoined = yield* Deferred.make<void>();
        const cloneCompleted = yield* Deferred.make<void>();

        const cloneTrackerLayer = layerCloneTracker((id) =>
          Effect.succeed(
            id === runningProjectId && cloneRunning
              ? {
                  projectId: runningProjectId,
                  remoteUrl: httpsRemote,
                  destinationPath: boxRepo,
                  repository: null,
                  phase: "running" as const,
                  stage: "receiving" as const,
                  detail: null,
                  percent: 50,
                  startedAt: "2026-01-01T00:00:00.000Z",
                  endedAt: null,
                  error: null,
                  sequence: 1,
                }
              : null,
          ),
        );
        const fleetLayer = layerFleet({
          previewCloneDestination: () =>
            Effect.succeed({
              destinationPath: boxRepo,
              displayPath: "~/mTalk/joining",
            }),
          ensureRepo: (input) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(cloneJoined, undefined).pipe(Effect.ignore);
              const done = yield* Deferred.isDone(cloneCompleted);
              if (!done) {
                return {
                  status: "cloning" as const,
                  repository: input.repository,
                  projectId: runningProjectId,
                  workspaceRoot: boxRepo,
                  title: "joining",
                };
              }
              cloneRunning = false;
              return {
                status: "already_present" as const,
                repository: input.repository,
                projectId: runningProjectId,
                workspaceRoot: boxRepo,
                title: "joining",
              };
            }),
        });

        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(
          boxRepo,
          path.join(root, "box-state"),
          turns,
          boxProjects,
          box,
          undefined,
          fleetLayer,
          cloneTrackerLayer,
        );
        const a = yield* makeLaptop(laptopRepo, turns);
        yield* linkTo(a.links, b, "full-access");
        yield* createThread(a, laptopRepo);

        // Running clone must offer autoClone (not direct projectId) so handoff joins it.
        const opts = yield* a.handoff.optionsWithContext(threadId, { canAutoClone: true });
        expect(opts.options[0]?.projectId).toBeNull();
        expect(opts.options[0]?.autoClone).toMatchObject({
          repository: "acme/joining",
          displayPath: "~/mTalk/joining",
        });

        const started = yield* a.handoff.start(
          { threadId, environmentId: box.environmentId, autoClone: true },
          { canAutoClone: true },
        );
        expect(started).toMatchObject({ state: "departing", phase: "cloning" });
        yield* Deferred.await(cloneJoined);
        yield* Deferred.succeed(cloneCompleted, undefined);

        const landed = yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff?.state === "departed",
        );
        if (landed.thread.handoff?.state !== "departed")
          return yield* Effect.die("expected departed");
        const boxThread = yield* b.orchestrator.getThreadProjection(landed.thread.handoff.threadId);
        expect(boxThread.thread.projectId).toBe(runningProjectId);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "cancels during phase:cloning pre-fence without touching target clone and retries failed moves with held message",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const httpsRemote = "https://github.com/acme/cancel-retry.git";
        yield* git(laptopRepo, ["remote", "set-url", "origin", httpsRemote]);
        yield* git(boxRepo, ["remote", "set-url", "origin", httpsRemote]);

        const boxProjects: Array<Project> = [];
        const cloneStarted = yield* Deferred.make<void>();
        let ensureOutcome: "cloning" | "fail" | "ready" = "cloning";
        const clonedProjectId = ProjectId.make("project:box-retry");

        const fleetLayer = layerFleet({
          previewCloneDestination: () =>
            Effect.succeed({
              destinationPath: boxRepo,
              displayPath: "~/mTalk/cancel-retry",
            }),
          ensureRepo: (input) =>
            Effect.gen(function* () {
              if (ensureOutcome === "cloning") {
                yield* Deferred.succeed(cloneStarted, undefined).pipe(Effect.ignore);
                return {
                  status: "cloning" as const,
                  repository: input.repository,
                  projectId: clonedProjectId,
                  workspaceRoot: boxRepo,
                  title: "cancel-retry",
                };
              }
              if (ensureOutcome === "fail") {
                return yield* new FleetError({
                  message: "Temporary network error during clone.",
                });
              }
              if (boxProjects.length === 0) {
                boxProjects.push(projectAt(clonedProjectId, boxRepo));
              }
              return {
                status: "already_present" as const,
                repository: input.repository,
                projectId: clonedProjectId,
                workspaceRoot: boxRepo,
                title: "cancel-retry",
              };
            }),
        });

        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(
          boxRepo,
          path.join(root, "box-state"),
          turns,
          boxProjects,
          box,
          undefined,
          fleetLayer,
        );
        const a = yield* makeLaptop(laptopRepo, turns);
        yield* linkTo(a.links, b, "full-access");
        yield* createThread(a, laptopRepo);

        // 1. Pre-fence cancel with keepMessage: true during phase: "cloning" preserves the carried
        // message in failed state (never dropping attachments) so mobile can immediately retry.
        const started = yield* a.handoff.start(
          {
            threadId,
            environmentId: box.environmentId,
            autoClone: true,
            message: {
              messageId: MessageId.make("message:cancel-keep"),
              text: "Keep me on cancel.",
              attachments: [],
              modelSelection,
            },
          },
          { canAutoClone: true },
        );
        expect(started).toMatchObject({ state: "departing", phase: "cloning" });
        yield* Deferred.await(cloneStarted);
        yield* a.handoff.cancel({ threadId, handoffId: started.handoffId, keepMessage: true });
        const afterKeepCancel = yield* a.orchestrator.getThreadProjection(threadId);
        expect(afterKeepCancel.thread.handoff).toMatchObject({
          state: "failed",
          lastError: "Move cancelled.",
          message: { text: "Keep me on cancel." },
        });
        // Clear message via take-back cancel.
        yield* a.handoff.cancel({
          threadId,
          handoffId: started.handoffId,
          messageId: MessageId.make("message:cancel-keep"),
        });

        // 2. Atomic confirmingImport fence rejects cancellation once import is underway.
        const fencedHandoffId = "handoff-fenced-1";
        yield* a.orchestrator.dispatch({
          type: "thread.handoff.update",
          commandId: CommandId.make("command:handoff:fence-setup"),
          threadId,
          expected: "failed",
          handoff: {
            state: "departing",
            handoffId: fencedHandoffId,
            environmentId: box.environmentId,
            label: box.label,
            confirmingImport: true,
          },
        });
        expect(
          yield* a.handoff.cancel({ threadId, handoffId: fencedHandoffId }).pipe(Effect.flip),
        ).toMatchObject({ reason: "refused" });
        expect(
          yield* a.handoff
            .cancel({ threadId, handoffId: fencedHandoffId, keepMessage: true })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "refused" });
        // Direct orchestrator dispatch of the message-preserving departing -> failed transition
        // with rejectIfConfirmingImport: true must also be rejected while confirmingImport is set.
        const fencedMessage = {
          messageId: MessageId.make("message:fence-preserved"),
          text: "Do not cancel during import.",
          attachments: [],
          modelSelection,
        };
        expect(
          yield* a.orchestrator
            .dispatch({
              type: "thread.handoff.update",
              commandId: CommandId.make("command:handoff:fence-direct-keep-message-cancel"),
              threadId,
              expected: "departing",
              expectedHandoffId: fencedHandoffId,
              rejectIfConfirmingImport: true,
              handoff: {
                state: "failed",
                handoffId: fencedHandoffId,
                environmentId: box.environmentId,
                label: box.label,
                message: fencedMessage,
                lastError: "Move cancelled.",
              },
            })
            .pipe(Effect.flip),
        ).toBeDefined();
        const stillFenced = yield* a.orchestrator.getThreadProjection(threadId);
        expect(stillFenced.thread.handoff).toMatchObject({
          state: "departing",
          handoffId: fencedHandoffId,
          confirmingImport: true,
        });
        yield* a.orchestrator.dispatch({
          type: "thread.handoff.update",
          commandId: CommandId.make("command:handoff:fence-reset"),
          threadId,
          expected: "departing",
          expectedHandoffId: fencedHandoffId,
          handoff: {
            state: "failed",
            handoffId: fencedHandoffId,
            environmentId: box.environmentId,
            label: box.label,
            lastError: "reset",
          },
        });

        // 3. Failed auto-clone with carried message holds the message; retry RPC lands it once target recovers.
        ensureOutcome = "fail";
        const failedStart = yield* a.handoff.start(
          {
            threadId,
            environmentId: box.environmentId,
            autoClone: true,
            message: {
              messageId: MessageId.make("message:retry-held"),
              text: "Please finish this on Box.",
              attachments: [],
              modelSelection,
            },
          },
          { canAutoClone: true },
        );
        expect(failedStart.state).toBe("departing");
        const failedProj = yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff?.state === "failed",
        );
        if (failedProj.thread.handoff?.state !== "failed")
          return yield* Effect.die("expected failed");
        expect(failedProj.thread.handoff.message?.text).toBe("Please finish this on Box.");

        ensureOutcome = "ready";
        yield* a.handoff.retry(
          { threadId, handoffId: failedProj.thread.handoff.handoffId },
          { canAutoClone: true },
        );
        const departed = yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff?.state === "departed",
        );
        if (departed.thread.handoff?.state !== "departed")
          return yield* Effect.die("expected departed");
        yield* until(b.orchestrator, departed.thread.handoff.threadId, (projection) =>
          projection.runs.some((run) => run.status === "completed"),
        );
        const seenTurns = yield* Ref.get(turns);
        expect(seenTurns.some((turn) => turn.text.includes("Please finish this on Box."))).toBe(
          true,
        );
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("refuses auto-clone when a repository only has a local file path remote (B10)", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      yield* git(laptopRepo, ["remote", "set-url", "origin", "file:///tmp/local-only-repo.git"]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, []);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);

      const opts = yield* a.handoff.optionsWithContext(threadId, { canAutoClone: true });
      expect(opts.options[0]?.autoClone).toBeUndefined();
      expect(opts.options[0]?.reason).toMatch(/no remote URL/i);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);
