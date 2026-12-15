import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import { expect, it } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import {
  ChatAttachmentId,
  CommandId,
  MessageId,
  WS_METHODS,
  EnvironmentId,
  ProviderInstanceId,
  ProjectId,
  RunId,
  ThreadId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadShell,
  type WorkstreamSend,
  WorkstreamError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as DateTime from "effect/DateTime";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";
import * as Sink from "effect/Sink";
import * as Chat from "./WorkstreamChat.ts";
import * as Rpc from "./rpc.ts";
import * as Organizer from "./WorkstreamOrganizer.ts";
import { WorkstreamDb } from "./WorkstreamDb.ts";
import { WorkstreamDispatchGuard } from "./dispatchGuard.ts";
import {
  DispatchModeLimit,
  type DispatchModes,
  exceededDispatchModeLimit,
} from "../../orchestration-v2/DispatchModeLimit.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Launch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as Projects from "../../orchestration-v2/ProjectStore.ts";
import * as Identity from "../../environment/ServerEnvironment.ts";
import * as Config from "../../config.ts";
import { createPendingAttachmentId } from "../../attachmentStore.ts";
import * as Settings from "../../serverSettings.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as Git from "../../vcs/GitVcsDriver.ts";
import * as SourceControl from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";
import * as orchestratorHandlers from "../../mcp/toolkits/orchestrator/handlers.ts";
import { liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import {
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
  OrchestratorThreadAboveModeLimitError,
} from "../../orchestration-v2/Orchestrator.ts";
import { LEAD_TURN_HINT } from "./chatRules.ts";

const env = EnvironmentId.make("local");
const member = ThreadId.make("member");
const lead = ThreadId.make("lead");
const projectId = ProjectId.make("project");
const selection = { instanceId: ProviderInstanceId.make("codex"), model: "chosen-model" };
const input: WorkstreamSend = {
  name: "Goal",
  sendId: "send-one",
  target: { type: "thread", threadId: member },
  message: { text: "  Original\nwords  ", attachments: [] },
  modelSelection: selection,
  projectId,
  scratchProjectId: ProjectId.make("scratch"),
};
const fixture = Effect.gen(function* () {
  const db = yield* Effect.acquireRelease(
    Effect.sync(() => new WorkstreamDb(":memory:")),
    (db) => Effect.sync(() => db.close()),
  );
  const lock = yield* KeyedLock.make<string>();
  const nameLock = yield* KeyedLock.make<string>();
  const launchStarted = yield* Deferred.make<void>();
  const launchRelease = yield* Deferred.make<void>();
  let holdLaunch = false;
  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
    [
      member,
      {
        ...liveThreadShell(member),
        projectId,
        modelSelection: selection,
        activeRunId: null,
        tags: ["ws:Goal"],
      },
    ],
    [lead, { ...liveThreadShell(lead), projectId, tags: ["ws-lead:Goal"] }],
  ]);
  const commands: OrchestrationV2ServerCommand[] = [];
  let modeRefusal: string | undefined;
  const launches: Launch.ThreadLaunchInput[] = [];
  const accepted = new Set<CommandId>();
  const rejected = new Map<CommandId, string>();
  let target = "member";
  let failReceipt = false;
  let loseDispatchResponse = false;
  let origin = true;
  let defaultBranch: string | null = "main";
  let providerDefault: string | null = "main";
  const gitRequests: string[][] = [];
  let localBranches = ["main"];
  let configuredBranch = "main";
  let renameDuringRoute = false;
  let replayActive = false;
  let memberTurn: DispatchModes | undefined;
  let beforeDispatch: ((limit: WorkstreamSend["runtimeMode"]) => void) | undefined;
  db.saveSnapshot({
    name: "Goal",
    goal: "Ship the app",
    members: [
      {
        environmentId: env,
        threadId: member,
        projectId,
        title: "Member",
        machine: "Mac",
        state: "idle",
        lastUser: "",
        lastAssistant: "",
        reachable: true,
      },
    ],
  });
  let dispatchEvents: ReadonlyArray<OrchestrationV2StoredEvent> = [];
  const dispatch = Effect.fn("test.dispatch")(function* (command: OrchestrationV2ServerCommand) {
    if (accepted.has(command.commandId)) return { sequence: commands.length, storedEvents: [] };
    const guard = yield* Effect.serviceOption(WorkstreamDispatchGuard);
    if (command.type === "message.dispatch" || command.type === "thread.runtime-mode.set") {
      const limit = yield* DispatchModeLimit;
      beforeDispatch?.(limit?.runtimeMode);
      const active = Option.getOrUndefined(guard);
      const reason =
        active?.commandId === command.commandId
          ? active.check(shells.get(command.threadId) ?? null)
          : undefined;
      if (reason)
        return yield* new OrchestratorCommandRejectedError({
          commandId: command.commandId,
          commandType: command.type,
          cause: reason,
        });
      if (
        memberTurn &&
        limit &&
        command.type === "message.dispatch" &&
        command.threadId === member &&
        command.deliveryIntent === "auto"
      ) {
        const mode = exceededDispatchModeLimit(limit, memberTurn);
        if (mode)
          return yield* new OrchestratorThreadAboveModeLimitError({
            commandId: command.commandId,
            threadId: member,
            mode,
            ...memberTurn,
          });
      }
    }
    if (command.type === "thread.runtime-mode.set" && modeRefusal)
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: modeRefusal,
      });
    if (command.type === "message.dispatch" && command.text === "/goal pause") {
      const cause = "There is no active goal to pause.";
      rejected.set(command.commandId, cause);
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause,
      });
    }
    accepted.add(command.commandId);
    commands.push(command);
    if (command.type === "message.dispatch" && loseDispatchResponse)
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
      });
    if (command.type === "thread.archive" || command.type === "thread.unarchive")
      shells.set(command.threadId, {
        ...shells.get(command.threadId)!,
        archivedAt: command.type === "thread.archive" ? DateTime.makeUnsafe(0) : null,
      });
    if (command.type === "thread.runtime-mode.set")
      shells.set(command.threadId, {
        ...shells.get(command.threadId)!,
        runtimeMode: command.runtimeMode,
      });
    if (command.type === "thread.create")
      shells.set(command.threadId, {
        ...liveThreadShell(command.threadId),
        projectId: command.projectId,
        title: command.title,
        tags: command.tags ?? [],
        modelSelection: command.modelSelection,
        runtimeMode: command.runtimeMode,
      });
    if (command.type === "thread.tag.set") {
      const shell = shells.get(command.threadId)!;
      shells.set(command.threadId, {
        ...shell,
        tags: command.tagged
          ? [...(shell.tags ?? []), command.tag]
          : shell.tags?.filter((t) => t !== command.tag),
      });
    }
    return { sequence: commands.length, storedEvents: dispatchEvents };
  });
  const fakedMessageId = () => {
    const messages = commands.filter((c) => c.type === "message.dispatch");
    return messages[messages.length - 1]?.messageId;
  };
  const services = Layer.mergeAll(
    Layer.mock(Organizer.WorkstreamOrganizer)({
      withSendLock: lock.withLock,
      withNameLock: nameLock.withLock,
      withNameLocks: Organizer.sortedLocks(nameLock),
      rename: (from, to, merge) => Effect.sync(() => db.rename(from, to, merge)),
      receipt: (id) => Effect.sync(() => db.receipt(id)),
      sends: (name, limit) => Effect.sync(() => db.sends(name, limit)),
      saveReceipt: (receipt) =>
        failReceipt
          ? Effect.fail(new WorkstreamError({ stage: "store" }))
          : Effect.sync(() => db.saveReceipt(receipt)),
      sendDecision: (id) => Effect.sync(() => db.sendDecision(id)),
      saveSendDecision: (id, decision) => Effect.sync(() => db.saveSendDecision(id, decision)),
      chatRead: (name) => Effect.sync(() => db.snapshot(name)),
      lead: (name) => Effect.sync(() => db.lead(name)),
      claimLead: (name, id) => Effect.sync(() => db.claimLead(name, id)),
      replaceLead: (name, dead, id) => Effect.sync(() => db.replaceLead(name, dead, id)),
      route: () =>
        target === "unavailable"
          ? Effect.fail(new WorkstreamError({ stage: "routing" }))
          : Effect.sync(() => {
              if (renameDuringRoute) db.rename("Goal", "Renamed");
              return { target, why: "It just replied about this" };
            }),
    }),
    Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: (id) => Effect.sync(() => shells.get(id) ?? null),
      getThreadRecords: () =>
        Effect.succeed({
          runs: [
            {
              id: RunId.make(replayActive ? "busy" : "queued-send"),
              userMessageId: fakedMessageId(),
              status: replayActive ? "running" : "queued",
            },
          ],
        } as never),
      hasReceipt: (id) => Effect.sync(() => accepted.has(id) || rejected.has(id)),
      getCommandReceipt: (id: CommandId) =>
        Effect.sync(() =>
          accepted.has(id) || rejected.has(id)
            ? Option.some({
                commandId: id,
                threadId: member,
                commandType: "message.dispatch",
                acceptedAt: DateTime.makeUnsafe(0),
                resultSequence: 0,
                status: rejected.has(id) ? ("rejected" as const) : ("accepted" as const),
                error: rejected.get(id) ?? null,
              })
            : Option.none(),
        ),
      dispatch,
    }),
    Layer.mock(Launch.ThreadLaunchService)({
      launch: (request) =>
        Effect.gen(function* () {
          if (holdLaunch) {
            yield* Deferred.succeed(launchStarted, undefined);
            yield* Deferred.await(launchRelease);
          }
          return yield* Effect.sync(() => {
            if (!accepted.has(request.commandId)) {
              accepted.add(request.commandId);
              launches.push(request);
              shells.set(request.threadId!, {
                ...liveThreadShell(request.threadId!),
                projectId: request.projectId,
                title: request.title,
              });
            }
            return undefined as never;
          });
        }),
    }),
    Layer.mock(Projects.ProjectStoreV2)({
      get: (id) => Effect.succeedSome({ id, workspaceRoot: "/home/user/acme/app" } as never),
    }),
    Layer.mock(Identity.ServerEnvironment)({
      getDescriptor: Effect.succeed({ environmentId: env } as never),
      getEnvironmentId: Effect.succeed(env),
    }),
    Layer.mock(Git.GitVcsDriver)({
      resolveDefaultBranchName: () => Effect.sync(() => defaultBranch),
      listLocalBranchNames: () => Effect.sync(() => localBranches),
      execute: (request) =>
        Effect.sync(() => {
          gitRequests.push([...request.args]);
          return {
            exitCode: ChildProcessSpawner.ExitCode(request.args[0] === "remote" && !origin ? 1 : 0),
            stdout: request.args[0] === "config" ? configuredBranch : "origin",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        }),
    }),
    Layer.mock(SourceControl.SourceControlProviderRegistry)({
      resolve: () =>
        Effect.succeed({ getDefaultBranch: () => Effect.succeed(providerDefault) } as never),
    }),
    Layer.mock(DocumentText.DocumentText)({}),
    Settings.layerTest(),
    Config.layerTest("/private/tmp", { prefix: "workstream-chat-test-" }),
    SecureRandom.layerWebCrypto,
    Layer.mock(RemoteDelegation.RemoteDelegation)({}),
  );
  const chat = yield* Chat.make.pipe(Effect.provide(services));
  return {
    db,
    shells,
    commands,
    launches,
    gitRequests,
    services,
    rejectModeChange: (reason: string) => {
      modeRefusal = reason;
    },
    holdLaunch: () => {
      holdLaunch = true;
    },
    launchStarted: Deferred.await(launchStarted),
    releaseLaunch: Deferred.succeed(launchRelease, undefined),
    rename: (from: string, to: string) =>
      Organizer.sortedLocks(nameLock)(
        [from, to],
        Effect.sync(() => db.rename(from, to)),
      ),
    send: (request = input) => chat.send(request).pipe(Effect.provide(services)),
    renameDuringRoute: () => {
      renameDuringRoute = true;
    },
    replayActive: () => {
      replayActive = true;
    },
    setDispatchEvents: (value: ReadonlyArray<OrchestrationV2StoredEvent>) => {
      dispatchEvents = value;
    },
    failReceipt: (value: boolean) => {
      failReceipt = value;
    },
    loseDispatchResponse: () => {
      loseDispatchResponse = true;
    },
    workspace: (value: {
      origin: boolean;
      defaultBranch: string | null;
      branches: string[];
      configured: string;
      providerDefault?: string | null;
    }) => {
      origin = value.origin;
      defaultBranch = value.defaultBranch;
      providerDefault = value.providerDefault === undefined ? "main" : value.providerDefault;
      localBranches = value.branches;
      configuredBranch = value.configured;
    },
    route: (value: string) => {
      target = value;
    },
    beforeDispatch: (run: NonNullable<typeof beforeDispatch>) => {
      beforeDispatch = run;
    },
    startMemberTurn: () => {
      const shell = shells.get(member)!;
      memberTurn = { runtimeMode: shell.runtimeMode, interactionMode: shell.interactionMode };
      shells.set(member, { ...shell, activeRunId: RunId.make("busy") });
    },
  };
});

it.effect(
  "delivers with auto steering by default and explicit queue when requested, replaying the send once",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.shells.set(member, { ...f.shells.get(member)!, activeRunId: RunId.make("busy") });
      const receipt = yield* f.send();
      expect(receipt.status).toBe("delivered");
      expect(yield* f.send()).toEqual(receipt);
      const delivered = f.commands.filter((c) => c.type === "message.dispatch");
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({
        threadId: member,
        text: input.message.text,
        modelSelection: selection,
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "auto",
        createdBy: "user",
        creationSource: "web",
      });
      expect(delivered[0]).not.toHaveProperty("explicitQueue");
      expect(delivered[0]).not.toHaveProperty("runtimeMode");
      const queuedReceipt = yield* f.send({
        ...input,
        sendId: "queue-mode",
        followUpBehavior: "queue",
      });
      expect(queuedReceipt.status).toBe("queued");
      const queuedCommand = f.commands.filter((c) => c.type === "message.dispatch")[1];
      expect(queuedCommand).toMatchObject({
        dispatchMode: { type: "queue_after_active" },
        explicitQueue: true,
      });
      expect(queuedCommand).not.toHaveProperty("deliveryIntent");
      // A cross-provider model change on a busy named thread queues instead of interrupting.
      const switchSelection = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
      };
      const switchReceipt = yield* f.send({
        ...input,
        sendId: "provider-switch",
        modelSelection: switchSelection,
      });
      expect(switchReceipt.status).toBe("queued");
      expect(f.commands.filter((c) => c.type === "message.dispatch")[2]).toMatchObject({
        modelSelection: switchSelection,
        dispatchMode: { type: "queue_after_active" },
        explicitQueue: true,
      });
      // Auto-routing to a busy member keeps the member's own model and steers without switching providers.
      const autoBusy = yield* f.send({
        ...input,
        sendId: "auto-busy",
        target: { type: "auto" },
        modelSelection: switchSelection,
      });
      expect(autoBusy.status).toBe("delivered");
      const autoCommand = f.commands.filter((c) => c.type === "message.dispatch")[3];
      expect(autoCommand).toMatchObject({
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "auto",
      });
      expect(
        autoCommand?.type === "message.dispatch" && autoCommand.modelSelection,
      ).toBeUndefined();
      // Even under default steer mode, if the target thread queued the run, the receipt reports queued.
      f.setDispatchEvents([
        {
          sequence: 1,
          event: {
            eventId: "ev-1",
            commandId: CommandId.make("cmd-1"),
            threadId: member,
            runId: RunId.make("queued-run"),
            nodeId: null,
            providerInstanceId: selection.instanceId,
            occurredAt: DateTime.makeUnsafe(0),
            type: "run.created",
            payload: {
              id: RunId.make("queued-run"),
              threadId: member,
              ordinal: 2,
              userMessageId: MessageId.make("m-queued"),
              rootNodeId: null,
              providerInstanceId: selection.instanceId,
              providerThreadId: null,
              modelSelection: selection,
              runtimeMode: "full-access",
              interactionMode: "default",
              status: "queued",
              activeAttemptId: null,
              error: null,
              createdAt: DateTime.makeUnsafe(0),
              updatedAt: DateTime.makeUnsafe(0),
              completedAt: null,
            },
          },
        } as unknown as OrchestrationV2StoredEvent,
      ]);
      const fallbackQueued = yield* f.send({ ...input, sendId: "provider-queued" });
      expect(fallbackQueued.status).toBe("queued");
      f.setDispatchEvents([]);
      f.failReceipt(true);
      const retryInput = { ...input, sendId: "lost-response", target: { type: "auto" as const } };
      expect(yield* f.send(retryInput).pipe(Effect.flip)).toMatchObject({ stage: "store" });
      f.failReceipt(false);
      f.route("new");
      f.shells.set(member, { ...f.shells.get(member)!, settledAt: DateTime.makeUnsafe(0) });
      expect(yield* f.send(retryInput)).toMatchObject({ threadId: member, status: "queued" });
      expect(f.commands.filter((c) => c.type === "message.dispatch")).toHaveLength(6);
      expect(f.launches).toEqual([]);
      f.db.rename("Goal", "Renamed");
      expect(f.db.sends("Renamed")).toMatchObject([
        { name: "Renamed", sendId: "lost-response" },
        { name: "Renamed", sendId: "provider-queued" },
        { name: "Renamed", sendId: "auto-busy" },
        { name: "Renamed", sendId: "provider-switch" },
        { name: "Renamed", sendId: "queue-mode" },
        { name: "Renamed", sendId: input.sendId },
      ]);
      f.db.rename("Renamed", "Merged", true);
      expect(f.db.sends("Merged")).toHaveLength(6);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a named destination never treats an imported thread ID as a routing instruction", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    for (const id of ["new", "answer"]) {
      const threadId = ThreadId.make(id);
      f.shells.set(threadId, { ...f.shells.get(member)!, id: threadId });
      const receipt = yield* f.send({
        ...input,
        sendId: id,
        target: { type: "thread", threadId, environmentId: env },
      });
      expect(receipt).toMatchObject({ status: "delivered", threadId });
    }
    expect(f.launches).toHaveLength(0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("the dispatch lock refuses settlement or a proposed plan after target resolution", () =>
  Effect.gen(function* () {
    for (const [patch, why] of [
      [{ settledAt: DateTime.makeUnsafe(0) }, "That thread is settled."],
      [{ snoozedUntil: DateTime.makeUnsafe("2030-01-01T00:00:00Z") }, "That thread is snoozed."],
      [{ hasActionableProposedPlan: true }, "That thread is awaiting your answer to its plan."],
    ] as const) {
      const f = yield* fixture;
      f.beforeDispatch(() => f.shells.set(member, { ...f.shells.get(member)!, ...patch }));
      expect(yield* f.send()).toMatchObject({ status: "refused", why });
      expect(f.commands).toEqual([]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "auto delivers the chosen key; new work launches from origin's default branch and is tagged",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      expect((yield* f.send({ ...input, target: { type: "auto" } })).status).toBe("delivered");
      expect(f.commands[0]).toMatchObject({ threadId: member });
      f.route("new");
      const receipt = yield* f.send({ ...input, sendId: "new-work", target: { type: "auto" } });
      expect(receipt.status).toBe("started");
      expect(f.launches[0]).toMatchObject({
        workspaceStrategy: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
        initialMessage: { text: input.message.text, attachments: [] },
        modelSelection: selection,
        createdBy: "user",
      });
      expect(f.shells.get(receipt.threadId!)?.tags).toContain("ws:Goal");
      yield* f.send({ ...input, sendId: "new-work", target: { type: "auto" } });
      expect(f.launches).toHaveLength(1);
      f.workspace({ origin: false, defaultBranch: null, branches: ["trunk"], configured: "trunk" });
      yield* f.send({ ...input, sendId: "local-default", target: { type: "new" } });
      expect(f.launches[1]?.workspaceStrategy).toEqual({
        type: "worktree",
        baseRef: "trunk",
        startFromOrigin: false,
      });
      f.workspace({ origin: false, defaultBranch: null, branches: [], configured: "" });
      expect(yield* f.send({ ...input, sendId: "non-git", target: { type: "new" } })).toMatchObject(
        { status: "started", why: expect.stringContaining("project folder") },
      );
      expect(f.launches[2]?.workspaceStrategy).toEqual({ type: "root" });
      f.workspace({
        origin: true,
        defaultBranch: null,
        providerDefault: null,
        branches: [],
        configured: "",
      });
      yield* f.send({ ...input, sendId: "remote-head-unset", target: { type: "new" } });
      expect(f.launches[3]?.workspaceStrategy).toMatchObject({
        type: "worktree",
        baseRef: "origin/main",
      });
      const requestsBeforeScratch = f.gitRequests.length;
      const scratchReceipt = yield* f.send({
        ...input,
        projectId: input.scratchProjectId!,
        sendId: "scratch",
        target: { type: "new" },
      });
      expect(f.launches[4]?.workspaceStrategy).toEqual({ type: "root" });
      expect(scratchReceipt.why).toContain("scratch project");
      expect(f.gitRequests.length).toBe(requestsBeforeScratch);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "workstream questions create an answer-only lead with the user's message and no setup turn",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.route("unavailable");
      expect(
        (yield* f.send({ ...input, sendId: "failed-route", target: { type: "auto" } })).status,
      ).toBe("refused");
      expect(f.commands).toHaveLength(0);
      f.route("new");
      const receipt = yield* f.send({
        ...input,
        target: { type: "lead" },
        runtimeMode: "approval-required",
      });
      expect(f.shells.get(receipt.threadId!)?.runtimeMode).toBe("approval-required");
      expect(f.launches).toHaveLength(0);
      f.route("answer");
      expect(receipt.status).toBe("answered");
      expect(f.db.snapshot("Goal")?.leadThreadId).toBe(receipt.threadId);
      expect(f.shells.get(receipt.threadId!)?.tags).toContain("ws-lead:Goal");
      expect(f.commands.filter((c) => c.type === "message.dispatch")).toMatchObject([
        { text: `${input.message.text}\n\n${LEAD_TURN_HINT}`, createdBy: "user" },
      ]);
      expect(f.commands.some((c) => c.commandId.startsWith("ws:instructions"))).toBe(false);
      f.shells.set(receipt.threadId!, {
        ...f.shells.get(receipt.threadId!)!,
        runtimeMode: "approval-required",
      });
      f.failReceipt(true);
      const lost = {
        ...input,
        sendId: "lead-lost",
        target: { type: "auto" as const },
        runtimeMode: "full-access" as const,
      };
      let steerLimit: WorkstreamSend["runtimeMode"];
      f.beforeDispatch((limit) => {
        steerLimit = limit;
      });
      yield* f.send(lost).pipe(Effect.flip);
      expect(steerLimit).toBe("approval-required");
      expect(f.shells.get(receipt.threadId!)?.runtimeMode).toBe("approval-required");
      expect(f.commands.some((c) => c.type === "thread.runtime-mode.set")).toBe(false);
      f.failReceipt(false);
      f.shells.set(receipt.threadId!, {
        ...f.shells.get(receipt.threadId!)!,
        archivedAt: DateTime.makeUnsafe(0),
      });
      const replayed = yield* f.send(lost);
      expect(f.shells.get(replayed.threadId!)?.archivedAt).toBeNull();
      // Sending to an existing busy lead steers with the same model and queues on a model switch.
      const leadOtherModel = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
      };
      f.shells.set(replayed.threadId!, {
        ...f.shells.get(replayed.threadId!)!,
        activeRunId: RunId.make("busy-lead"),
      });
      yield* f.send({
        ...input,
        sendId: "lead-steer",
        target: { type: "auto" },
      });
      expect(f.commands.filter((c) => c.type === "message.dispatch").at(-1)).toMatchObject({
        threadId: replayed.threadId,
        modelSelection: selection,
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "auto",
      });
      yield* f.send({
        ...input,
        sendId: "lead-switch",
        target: { type: "auto" },
        modelSelection: leadOtherModel,
      });
      expect(f.commands.filter((c) => c.type === "message.dispatch").at(-1)).toMatchObject({
        threadId: replayed.threadId,
        modelSelection: leadOtherModel,
        dispatchMode: { type: "queue_after_active" },
        explicitQueue: true,
      });
      const orphan = yield* fixture;
      orphan.route("answer");
      orphan.failReceipt(true);
      yield* orphan.send(lost).pipe(Effect.flip);
      const created = orphan.commands.find((c) => c.type === "thread.create")!;
      orphan.shells.set(created.threadId, {
        ...orphan.shells.get(created.threadId)!,
        archivedAt: DateTime.makeUnsafe(0),
      });
      orphan.failReceipt(false);
      const recovered = yield* orphan.send(lost);
      expect(recovered.threadId).toBe(created.threadId);
      expect(orphan.commands.filter((c) => c.type === "thread.unarchive")).toHaveLength(1);
      expect(orphan.shells.get(recovered.threadId!)?.archivedAt).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("Ask lead and Auto lower permissions before sending and never steer a broader turn", () =>
  Effect.gen(function* () {
    for (const type of ["lead", "auto"] as const) {
      const f = yield* fixture;
      f.route("answer");
      f.db.claimLead("Goal", lead);
      f.shells.set(lead, {
        ...f.shells.get(lead)!,
        modelSelection: selection,
        activeRunId: type === "lead" ? null : RunId.make("busy"),
      });
      const receipt = yield* f.send({
        ...input,
        target: { type },
        runtimeMode: "approval-required",
      });
      expect(receipt).toMatchObject({
        status: "answered",
        threadId: lead,
        why: "Sent to the workstream lead",
      });
      expect(f.shells.get(lead)?.runtimeMode).toBe("approval-required");
      expect(f.commands.filter((c) => c.type !== "thread.tag.set")).toMatchObject([
        { type: "thread.runtime-mode.set", threadId: lead, runtimeMode: "approval-required" },
        {
          type: "message.dispatch",
          threadId: lead,
          text: `${input.message.text}\n\n${LEAD_TURN_HINT}`,
          ...(type === "auto"
            ? { dispatchMode: { type: "queue_after_active" }, explicitQueue: true }
            : {}),
        },
      ]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("tightening a busy member queues and later sends cannot steer its broader turn", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.startMemberTurn();
    const lowered = yield* f.send({ ...input, runtimeMode: "approval-required" });
    expect(lowered.status).toBe("queued");
    expect(f.commands).toMatchObject([
      { type: "thread.runtime-mode.set", runtimeMode: "approval-required" },
      {
        type: "message.dispatch",
        dispatchMode: { type: "queue_after_active" },
        explicitQueue: true,
      },
    ]);
    for (const type of ["thread", "auto"] as const) {
      const sent = yield* f.send({
        ...input,
        sendId: `later-${type}`,
        target: type === "auto" ? { type } : input.target,
      });
      expect(sent.status).toBe("refused");
      expect(f.db.receipt(sent.sendId)).toEqual(sent);
    }
    expect(f.commands).toHaveLength(2);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a named send refuses stale permissions before changing mode or delivering", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const target = { type: "thread", threadId: member } as const;
    const raised = yield* f.send({
      ...input,
      target: { ...target, expectedRuntimeMode: "approval-required" },
    });
    expect(raised.status).toBe("refused");
    f.shells.set(member, { ...f.shells.get(member)!, runtimeMode: "approval-required" });
    const lowered = yield* f.send({
      ...input,
      sendId: "stricter",
      target: { ...target, expectedRuntimeMode: "full-access" },
      runtimeMode: "auto-accept-edits",
    });
    expect(lowered.status).toBe("refused");
    expect(f.commands).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("member dispatch preserves a stricter caller limit", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.startMemberTurn();
    const supervised = Effect.provideService(DispatchModeLimit, {
      runtimeMode: "approval-required",
      interactionMode: "default",
    });
    expect(yield* f.send().pipe(supervised)).toMatchObject({
      status: "refused",
      why: "That thread's permissions exceed this sender's limit.",
    });
    f.shells.set(member, { ...f.shells.get(member)!, runtimeMode: "approval-required" });
    const raised = yield* f
      .send({ ...input, sendId: "raise", runtimeMode: "full-access" })
      .pipe(supervised);
    expect(raised.status).toBe("refused");
    expect(f.shells.get(member)?.runtimeMode).toBe("approval-required");
    expect(f.commands).toHaveLength(0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "lead and member guards refuse mode races before changing permissions or queueing a message",
  () =>
    Effect.gen(function* () {
      for (const target of [lead, member])
        for (const changeAt of [1, 2]) {
          const f = yield* fixture;
          f.db.claimLead("Goal", lead);
          let calls = 0;
          const concurrentMode = changeAt === 1 ? "approval-required" : "auto";
          f.beforeDispatch(() => {
            if (++calls === changeAt)
              f.shells.set(target, { ...f.shells.get(target)!, runtimeMode: concurrentMode });
          });
          const receipt = yield* f.send({
            ...input,
            target: target === lead ? { type: "lead" } : input.target,
            runtimeMode: "auto-accept-edits",
            followUpBehavior: "queue",
          });
          expect(receipt.status).toBe("refused");
          expect(f.shells.get(target)?.runtimeMode).toBe(concurrentMode);
          expect(f.commands.some((c) => c.type === "message.dispatch")).toBe(false);
        }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("Lead and member sends save mode refusals without delivery", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.db.claimLead("Goal", lead);
    const why = "Wait for background agents to finish.";
    f.rejectModeChange(why);
    const receipt = yield* f.send({
      ...input,
      target: { type: "lead" },
      runtimeMode: "approval-required",
    });
    expect(receipt).toMatchObject({ status: "refused", why });
    expect(f.db.receipt(input.sendId)).toEqual(receipt);
    const named = yield* f.send({
      ...input,
      sendId: "member-mode",
      target: { type: "thread", threadId: member, environmentId: env },
      runtimeMode: "approval-required",
    });
    expect(named).toMatchObject({ status: "refused", why });
    expect(f.db.receipt("member-mode")).toEqual(named);
    expect(f.commands.some((c) => c.type === "message.dispatch")).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a lead cannot send messages before local or linked forwarding", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const context: McpInvocationContext.McpInvocationScope = {
      environmentId: env,
      requestNamespace: "guard-test",
      thread: {
        threadId: lead,
        providerInstanceId: selection.instanceId,
        providerSessionId: "provider",
      },
      client: undefined,
      capabilities: new Set(["orchestration"]),
      issuedAt: 0,
    };
    for (const environmentId of [env, EnvironmentId.make("remote")]) {
      const result = yield* Effect.gen(function* () {
        const built = yield* OrchestratorToolkit;
        const { result } = yield* built
          .handle("t3_thread_send", {
            environmentId,
            threadId: member,
            message: "Never relay",
            mode: "queue",
          })
          .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
        return result;
      }).pipe(
        Effect.provide(McpToolAccess.HandlersLayer.layer(orchestratorHandlers.layer)),
        Effect.provideService(McpInvocationContext.McpInvocationContext, context),
        Effect.provide(
          Layer.merge(f.services, Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({})),
        ),
      );
      expect(result).toMatchObject({
        code: "capability_denied",
        message: expect.stringContaining("Only the owner"),
      });
    }
    expect(f.commands).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "honors supervised new-thread sends and changes an existing target mode before dispatch",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.db.saveSnapshot({ name: "Goal", goal: "", members: [] });
      yield* f.send({ ...input, runtimeMode: "approval-required" });
      expect(f.commands.slice(0, 2).map((c) => c.type)).toEqual([
        "thread.runtime-mode.set",
        "message.dispatch",
      ]);
      expect(f.commands[0]).toMatchObject({ runtimeMode: "approval-required" });
      yield* f.send({
        ...input,
        sendId: "supervised-new",
        runtimeMode: "approval-required",
        target: { type: "new" },
      });
      expect(f.launches[0]).toMatchObject({ runtimeMode: "approval-required" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
it.effect("refuses a send renamed during routing before it creates, tags or dispatches", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.route("new");
    f.renameDuringRoute();
    expect(yield* f.send({ ...input, target: { type: "auto" } })).toMatchObject({
      status: "refused",
      why: "This workstream was renamed. Send again.",
    });
    expect(f.commands).toEqual([]);
    expect(f.launches).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
it.effect("an accepted retry reports delivered when its own run is active", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const request: WorkstreamSend = {
      ...input,
      target: { type: "thread", threadId: member, expectedRuntimeMode: "full-access" },
      runtimeMode: "approval-required",
    };
    f.loseDispatchResponse();
    const error = yield* f.send(request).pipe(Effect.flip);
    expect(error.cause).toMatchObject({ _tag: "OrchestratorDispatchError" });
    expect(f.shells.get(member)?.runtimeMode).toBe("approval-required");
    f.replayActive();
    f.shells.set(member, { ...f.shells.get(member)!, activeRunId: RunId.make("busy") });
    expect(yield* f.send(request)).toMatchObject({ status: "delivered" });
    expect(f.shells.get(member)?.runtimeMode).toBe("approval-required");
    expect(f.commands.filter((c) => c.type === "message.dispatch")).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("Auto preserves a supervised member and a guarded refusal cannot change its mode", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.shells.set(member, { ...f.shells.get(member)!, runtimeMode: "approval-required" });
    yield* f.send({ ...input, target: { type: "auto" }, runtimeMode: "full-access" });
    expect(f.commands.map((c) => c.type)).toEqual(["message.dispatch"]);
    expect(f.shells.get(member)?.runtimeMode).toBe("approval-required");
    f.beforeDispatch(() =>
      f.shells.set(member, { ...f.shells.get(member)!, settledAt: DateTime.makeUnsafe(0) }),
    );
    expect(
      yield* f.send({ ...input, sendId: "race-mode", runtimeMode: "full-access" }),
    ).toMatchObject({ status: "refused", why: "That thread is settled." });
    expect(f.shells.get(member)?.runtimeMode).toBe("approval-required");
    expect(f.commands.map((c) => c.type)).toEqual(["message.dispatch"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a durable rejection restores member permissions and cannot replay as delivery", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.shells.set(member, { ...f.shells.get(member)!, runtimeMode: "approval-required" });
    const request: WorkstreamSend = {
      ...input,
      runtimeMode: "full-access",
      message: { text: "/goal pause", attachments: [] },
    };
    // The command decision survives even if the workstream receipt cannot be saved.
    f.failReceipt(true);
    yield* f.send(request).pipe(Effect.flip);
    const afterFailure = f.shells.get(member)?.runtimeMode;
    f.failReceipt(false);
    const result = yield* f.send(request);
    expect({ afterFailure, status: result.status }).toEqual({
      afterFailure: "approval-required",
      status: "refused",
    });
    expect(result.why).toBe("There is no active goal to pause.");
    expect(f.db.receipt(request.sendId)).toEqual(result);
    expect(f.commands.map((c) => c.type)).toEqual([
      "thread.runtime-mode.set",
      "thread.runtime-mode.set",
    ]);
    expect((yield* f.send({ ...request, sendId: "again" })).status).toBe("refused");
    expect(f.shells.get(member)?.runtimeMode).toBe("approval-required");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a missing upload restores member permissions and the same send can be retried", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.shells.set(member, { ...f.shells.get(member)!, runtimeMode: "approval-required" });
    const request: WorkstreamSend = {
      ...input,
      target: { type: "thread", threadId: member, expectedRuntimeMode: "approval-required" },
      runtimeMode: "full-access",
    };
    const error = yield* f
      .send({
        ...request,
        message: {
          text: input.message.text,
          attachments: [
            {
              id: ChatAttachmentId.make(createPendingAttachmentId()),
              type: "image",
              name: "missing.png",
              mimeType: "image/png",
              sizeBytes: 10,
            },
          ],
        },
      })
      .pipe(Effect.flip);
    expect(error.cause).toMatchObject({
      _tag: "AttachmentClaimError",
      message: expect.stringContaining("attachment not found"),
    });
    expect(f.shells.get(member)?.runtimeMode).toBe("approval-required");
    expect(f.commands.map((c) => c.type)).toEqual([
      "thread.runtime-mode.set",
      "thread.runtime-mode.set",
    ]);
    expect((yield* f.send(request)).status).toBe("delivered");
    expect(f.shells.get(member)?.runtimeMode).toBe("full-access");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a refused message restores the mode only if no one changed it before rollback", () =>
  Effect.gen(function* () {
    for (const concurrent of [false, true]) {
      const f = yield* fixture;
      f.shells.set(member, { ...f.shells.get(member)!, runtimeMode: "approval-required" });
      let calls = 0;
      f.beforeDispatch(() => {
        if (++calls === 2)
          f.shells.set(member, { ...f.shells.get(member)!, settledAt: DateTime.makeUnsafe(0) });
        if (concurrent && calls === 3)
          f.shells.set(member, { ...f.shells.get(member)!, runtimeMode: "auto" });
      });
      expect(
        yield* f.send({ ...input, sendId: "mode-then-settle", runtimeMode: "full-access" }),
      ).toMatchObject({ status: "refused", why: "That thread is settled." });
      expect(f.shells.get(member)?.runtimeMode).toBe(concurrent ? "auto" : "approval-required");
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a rename waits for an in-flight launch, moves its receipt and retags its thread", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.holdLaunch();
    const send = yield* f.send({ ...input, target: { type: "new" } }).pipe(Effect.forkChild);
    yield* f.launchStarted;
    // Ten newer receipts push the launch's receipt past the page's latest-ten window.
    for (let i = 0; i < 10; i++)
      f.db.saveReceipt({
        sendId: `newer-${i}`,
        name: "Goal",
        text: "newer",
        attachmentCount: 0,
        status: "delivered",
        auto: false,
        why: "You chose it",
        createdAt: `2999-01-01T00:00:0${i}.000Z`,
      });
    const rpc = yield* Rpc.handlers.pipe(Effect.provide(f.services));
    const renamed = yield* rpc[WS_METHODS.mtalkWorkstreamsRename]({
      from: "Goal",
      to: "Renamed",
      merge: false,
      operationId: CommandId.make("op"),
    }).pipe(Effect.provide(f.services), Effect.forkChild({ startImmediately: true }));
    // Give an unlocked rename every chance to finish before the launch does.
    for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
    expect(f.db.snapshot("Goal")).not.toBeNull();
    expect(f.db.snapshot("Renamed")).toBeNull();
    yield* f.releaseLaunch;
    expect(yield* Fiber.join(send)).toMatchObject({ status: "started", name: "Goal" });
    yield* Fiber.join(renamed);
    expect(f.db.sends("Goal")).toEqual([]);
    const launched = f.db.sends("Renamed", 50).find((r) => r.sendId === input.sendId);
    expect(launched).toMatchObject({ name: "Renamed", status: "started" });
    const started = launched!.threadId!;
    expect(f.shells.get(started)?.tags).toContain("ws:Renamed");
    expect(f.shells.get(started)?.tags).not.toContain("ws:Goal");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "after a merge, a launch older than the destination's newest 50 receipts is still retagged",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const receipt = (sendId: string, name: string, createdAt: string) => ({
        sendId,
        name,
        text: "",
        attachmentCount: 0,
        status: "delivered" as const,
        auto: false,
        why: "You chose it",
        createdAt,
      });
      for (let i = 0; i < 50; i++)
        f.db.saveReceipt(
          receipt(`dest-${i}`, "Merged", `2999-01-01T00:00:${String(i).padStart(2, "0")}.000Z`),
        );
      f.db.saveReceipt({
        ...receipt("launch", "Goal", "2000-01-01T00:00:00.000Z"),
        status: "started",
        threadId: member,
      });
      f.db.rename("Goal", "Merged", true);
      expect(f.db.sends("Merged", 1000)).toHaveLength(51);
      yield* Chat.retagStartedAfterRename("Goal", "Merged", "op").pipe(Effect.provide(f.services));
      expect(f.shells.get(member)?.tags).toContain("ws:Merged");
      expect(f.shells.get(member)?.tags).not.toContain("ws:Goal");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "remote and ambiguous legacy destinations are refused until a local thread is selected",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const remote = ThreadId.make("remote-member");
      const snapshot = f.db.snapshot("Goal")!;
      f.db.saveSnapshot({
        ...snapshot,
        members: [
          ...snapshot.members,
          { ...snapshot.members[0]!, environmentId: EnvironmentId.make("studio") },
          {
            ...snapshot.members[0]!,
            environmentId: EnvironmentId.make("studio"),
            threadId: remote,
            machine: "Studio Mac",
          },
        ],
      });
      expect(
        yield* f.send({ ...input, sendId: "remote", target: { type: "thread", threadId: remote } }),
      ).toMatchObject({
        status: "refused",
        why: "That thread is on Studio Mac; open it beside the chat to message it there",
      });
      expect(yield* f.send(input)).toMatchObject({ status: "refused" });
      expect(f.commands.filter((c) => c.type === "message.dispatch")).toEqual([]);
      expect(
        yield* f.send({
          ...input,
          sendId: "local",
          target: { type: "thread", threadId: member, environmentId: env },
        }),
      ).toMatchObject({ status: "delivered", threadId: member, environmentId: env });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
