import * as Option from "effect/Option";
import * as Project from "../../project/ProjectService.ts";
import { WorkstreamDispatchGuard } from "./dispatchGuard.ts";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";
import * as orchestratorHandlers from "../../mcp/toolkits/orchestrator/handlers.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ThreadId,
  ProviderInstanceId,
  ProjectId,
  WS_METHODS,
  OrchestrationV2ConversationMessage,
  WorkstreamError,
  type OrchestrationV2ThreadShell,
  RunId,
} from "@t3tools/contracts";
import {
  OrchestratorDispatchError,
  OrchestratorCommandRejectedError,
} from "../../orchestration-v2/Orchestrator.ts";
import { ThreadToolkit } from "../../mcp/toolkits/thread/tools.ts";
import * as threadHandlers from "../../mcp/toolkits/thread/handlers.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Sink from "effect/Sink";
import { WorkstreamDb } from "./WorkstreamDb.ts";
import { WorkstreamOrganizer } from "./WorkstreamOrganizer.ts";
import { WorkstreamToolkit, handlersLayer } from "./WorkstreamMcpToolkit.ts";
import { handlers } from "./rpc.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";

const env = EnvironmentId.make("local"),
  remote = EnvironmentId.make("remote");
const lead = ThreadId.make("lead"),
  member = ThreadId.make("member"),
  messageId = MessageId.make("source");
const epoch = DateTime.makeUnsafe(0);
const decodeMessage = Schema.decodeSync(OrchestrationV2ConversationMessage);
function fixture() {
  const db = new WorkstreamDb(":memory:");
  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
    [lead, { ...liveThreadShell(lead), tags: ["ws-lead:Goal"], activeRunId: RunId.make("active") }],
    [member, { ...liveThreadShell(member), tags: ["ws:Goal"] }],
  ]);
  let source = decodeMessage({
    id: messageId,
    threadId: lead,
    runId: RunId.make("active"),
    nodeId: null,
    role: "user",
    text: "  Keep exactly\nthese words  ",
    attachments: [],
    streaming: false,
    createdBy: "user",
    creationSource: "web",
    createdAt: epoch,
    updatedAt: epoch,
  });
  db.saveSnapshot({
    name: "Goal",
    leadThreadId: lead,
    goal: "",
    members: [
      {
        environmentId: env,
        threadId: member,
        projectId: shells.get(member)!.projectId,
        title: "Member",
        machine: "Local",
        state: "idle",
        lastUser: "",
        lastAssistant: "",
        reachable: true,
      },
    ],
  });
  const receipts = new Set<CommandId>();
  const commands: Parameters<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>[0][] =
    [];
  const sent: Parameters<ThreadManagement.ThreadManagementService["Service"]["sendToThread"]>[0][] =
    [];
  let rejectCreate = false;
  let rejectFirst = false;
  let launchedMember = false;
  let atDispatch: (() => void) | undefined;
  const store = Layer.mock(WorkstreamOrganizer)({
    lead: (name) => Effect.sync(() => db.lead(name)),
    claimLead: (name, id) => Effect.sync(() => db.claimLead(name, id)),
    replaceLead: (name, dead, id) => Effect.sync(() => db.replaceLead(name, dead, id)),
    chatRead: (name) => Effect.sync(() => db.snapshot(name)),
    snapshot: (s) => Effect.sync(() => db.saveSnapshot(s)),
    evidence: () =>
      Effect.succeed(
        launchedMember
          ? [
              {
                environmentId: env,
                threadId: member,
                scheduled: false,
                launchedBy: { environmentId: env, threadId: lead },
              },
            ]
          : [],
      ),
    rename: (from, to, merge) => Effect.sync(() => db.rename(from, to, merge)),
  });
  const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (id) => Effect.sync(() => shells.get(id) ?? null),
    getMessagesById: () => Effect.sync(() => new Map([[messageId, source]])),
    hasReceipt: (id) => Effect.sync(() => receipts.has(id)),
    dispatch: (cmd) =>
      Effect.gen(function* () {
        const guard = yield* WorkstreamDispatchGuard;
        if (cmd.type === "message.dispatch") {
          atDispatch?.();
          const reason = guard?.check(shells.get(cmd.threadId) ?? null);
          if (reason)
            return yield* new OrchestratorCommandRejectedError({
              commandId: cmd.commandId,
              commandType: cmd.type,
              cause: reason,
            });
        }
        if (cmd.type === "thread.create" && rejectCreate)
          return yield* new OrchestratorDispatchError({
            commandId: cmd.commandId,
            commandType: cmd.type,
            cause: "create rejected",
          });
        if (!receipts.has(cmd.commandId)) {
          commands.push(cmd);
          receipts.add(cmd.commandId);
          if (cmd.type === "thread.create")
            shells.set(cmd.threadId, {
              ...liveThreadShell(cmd.threadId),
              projectId: cmd.projectId,
              tags: cmd.tags ?? [],
            });
          if (cmd.type === "thread.tag.set") {
            const shell = shells.get(cmd.threadId)!;
            shells.set(cmd.threadId, {
              ...shell,
              tags: cmd.tagged
                ? [...(shell.tags ?? []), cmd.tag]
                : shell.tags?.filter((t) => t !== cmd.tag),
            });
          }
        }
        return { sequence: commands.length, storedEvents: [] };
      }),
    sendToThread: (input) =>
      Effect.gen(function* () {
        if (rejectFirst && input.createdBy === "user")
          return yield* new OrchestratorDispatchError({
            commandId: input.commandId,
            commandType: "message.dispatch",
            cause: "first send failed",
          });
        if (!sent.some((s) => s.commandId === input.commandId)) sent.push(input);
        return undefined as never;
      }),
  });
  const context: McpInvocationContext.McpInvocationScope = {
    environmentId: env,
    requestNamespace: "test",
    thread: {
      threadId: lead,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerSessionId: "provider",
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  };
  const services = Layer.mergeAll(
    SecureRandom.layerWebCrypto,
    Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
      interruptThread: () => Effect.die("A Workstream lead must never reach interrupt dispatch"),
    }),
    store,
    threads,
    Layer.mock(Project.ProjectService)({
      getById: (id) =>
        Effect.succeed(id === "missing" ? Option.none() : Option.some({ id } as never)),
    }),
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(env),
      getDescriptor: Effect.die("unused"),
    }),
  );
  const call = (tool: "mtalk_workstream_forward" | "mtalk_workstream_start", input: unknown) =>
    Effect.gen(function* () {
      const built = yield* WorkstreamToolkit;
      const { result } = yield* built
        .handle(tool, input as never)
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
      return result;
    }).pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(handlersLayer)),
      Effect.provideService(McpInvocationContext.McpInvocationContext, context),
      Effect.provide(services),
    );
  const rpc = () => handlers.pipe(Effect.provide(services));
  return {
    db,
    shells,
    commands,
    sent,
    receipts,
    call,
    rpc,
    services,
    setSource: (overrides: Record<string, unknown>) => {
      source = { ...source, ...overrides };
    },
    launchedMember: () => {
      launchedMember = true;
    },
    failFirst: (fail: boolean) => {
      rejectFirst = fail;
    },
    atDispatch: (run: () => void) => {
      atDispatch = run;
    },
    rejectCreate: () => {
      rejectCreate = true;
    },
  };
}
const forwardInput = { targetEnvironmentId: env, threadId: member, sourceMessageId: messageId };
it.effect(
  "forward/start handler rejects non-leads, stale lead snapshots, restricted callers, and non-member targets",
  () =>
    Effect.gen(function* () {
      for (const tool of ["mtalk_workstream_forward", "mtalk_workstream_start"] as const) {
        for (const invalid of ["non-lead", "snapshot", "access"]) {
          const f = fixture();
          try {
            if (invalid === "non-lead") f.shells.set(lead, liveThreadShell(lead));
            if (invalid === "snapshot")
              f.db.saveSnapshot({
                ...f.db.snapshot("Goal")!,
                leadThreadId: ThreadId.make("another"),
              });
            if (invalid === "access")
              f.shells.set(lead, { ...f.shells.get(lead)!, runtimeMode: "approval-required" });
            expect(
              yield* f.call(
                tool,
                tool === "mtalk_workstream_forward" ? forwardInput : { sourceMessageId: messageId },
              ),
            ).toHaveProperty("status", "refused");
            expect(f.commands.filter((c) => c.type === "message.dispatch")).toEqual([]);
          } finally {
            f.db.close();
          }
        }
      }
      const f = fixture();
      try {
        expect(
          yield* f.call("mtalk_workstream_forward", {
            ...forwardInput,
            threadId: ThreadId.make("not-member"),
          }),
        ).toHaveProperty("status", "refused");
        expect(f.commands.filter((c) => c.type === "message.dispatch")).toEqual([]);
      } finally {
        f.db.close();
      }
    }),
);
it.effect(
  "both handlers reject every synthetic source kind and retain exact owner text once on replay",
  () =>
    Effect.gen(function* () {
      for (const tool of ["mtalk_workstream_forward", "mtalk_workstream_start"] as const) {
        const input =
          tool === "mtalk_workstream_forward" ? forwardInput : { sourceMessageId: messageId };
        for (const overrides of [
          { runId: RunId.make("old") },
          { runId: null },
          { createdBy: "agent" },
          { role: "assistant" },
          { threadId: member },
          { senderThreadId: member },
          { linkedSender: {} },
          { context: { guest: {} } },
          ...[
            "scheduledTaskId",
            "notification",
            "delegatedCompletion",
            "idleCompaction",
            "workflowScript",
          ].map((key) => ({ [key]: true })),
          ...[undefined, "server", "mcp", "provider", "unknown"].map((creationSource) => ({
            creationSource,
          })),
          { id: MessageId.make("async-answer:request") },
        ]) {
          const f = fixture();
          try {
            f.setSource(overrides);
            expect(yield* f.call(tool, input)).toHaveProperty("status", "refused");
            expect(f.commands.filter((c) => c.type === "message.dispatch")).toEqual([]);
          } finally {
            f.db.close();
          }
        }
        const f = fixture();
        try {
          yield* f.call(tool, input);
          yield* f.call(tool, input);
          const sends = f.commands.filter((c) => c.type === "message.dispatch");
          expect(sends).toHaveLength(1);
          expect(sends[0]).toMatchObject({
            text: "  Keep exactly\nthese words  ",
            createdBy: "user",
            dispatchMode: { type: "queue_after_active" },
          });
        } finally {
          f.db.close();
        }
      }
    }),
);
it.effect("both tools refuse other Macs even with a full access peer link", () =>
  Effect.gen(function* () {
    for (const tool of ["mtalk_workstream_forward", "mtalk_workstream_start"] as const) {
      const f = fixture();
      try {
        const snapshot = f.db.snapshot("Goal")!;
        f.db.saveSnapshot({
          ...snapshot,
          members: snapshot.members.map((m) => ({ ...m, environmentId: remote, machine: "m1" })),
        });
        const result = yield* f.call(
          tool,
          tool === "mtalk_workstream_forward"
            ? { ...forwardInput, targetEnvironmentId: remote }
            : { sourceMessageId: messageId, environmentId: remote },
        );
        expect(result).toMatchObject({ status: "refused", reason: expect.stringContaining("m1") });
        expect(f.commands).toEqual([]);
      } finally {
        f.db.close();
      }
    }
  }),
);
it.effect(
  "launch validates conflict before claiming, replaces an archived claim, and replays idempotently",
  () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const input = {
          name: "Goal",
          threadId: lead,
          messageId,
          text: "hello",
          projectId: f.shells.get(lead)!.projectId,
          modelSelection: f.shells.get(lead)!.modelSelection,
        };
        const rpc = yield* f.rpc();
        const launch = (i = input) =>
          rpc[WS_METHODS.mtalkWorkstreamsLaunch](i).pipe(Effect.provide(f.services));
        f.shells.set(lead, { ...f.shells.get(lead)!, tags: ["ws-lead:Other"] });
        expect(yield* launch().pipe(Effect.flip)).toBeInstanceOf(WorkstreamError);
        expect(f.db.lead("Goal")).toBeNull();
        f.shells.set(lead, { ...f.shells.get(lead)!, tags: ["ws-lead:Goal"] });
        yield* launch();
        yield* launch();
        expect(f.sent).toHaveLength(2);
        expect(f.commands.filter((c) => c.type === "thread.tag.set")).toHaveLength(1);
        f.shells.set(lead, { ...f.shells.get(lead)!, archivedAt: epoch });
        const replacement = ThreadId.make("replacement");
        expect(yield* launch({ ...input, threadId: replacement })).toEqual({
          threadId: replacement,
        });
        expect(f.db.lead("Goal")).toBe(replacement);
        expect(
          f.commands.find((c) => c.type === "thread.tag.set" && c.threadId === replacement)
            ?.commandId,
        ).toContain("Goal");
      } finally {
        f.db.close();
      }
    }),
);

it.effect("rename and merge follow claimed leads without a cheap-model organizer", () =>
  Effect.gen(function* () {
    for (const merge of [false, true]) {
      const f = fixture();
      try {
        f.db.claimLead("Goal", lead);
        const rpc = yield* f.rpc();
        yield* rpc[WS_METHODS.mtalkWorkstreamsRename]({ from: "Goal", to: "Renamed", merge }).pipe(
          Effect.provide(f.services),
        );
        expect(f.db.lead("Goal")).toBeNull();
        if (merge)
          expect(f.commands).toContainEqual(
            expect.objectContaining({ type: "thread.archive", threadId: lead }),
          );
        else {
          expect(f.db.lead("Renamed")).toBe(lead);
          expect(f.shells.get(lead)?.tags).toEqual(["ws-lead:Renamed"]);
          expect(f.db.snapshot("Renamed")?.leadThreadId).toBe(lead);
        }
      } finally {
        f.db.close();
      }
    }
  }),
);
it.effect(
  "a rejected create never inserts a claim, and a missing claimed shell can be replaced",
  () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const input = {
          name: "Goal",
          threadId: ThreadId.make("fresh"),
          messageId,
          text: "hello",
          projectId: f.shells.get(lead)!.projectId,
          modelSelection: f.shells.get(lead)!.modelSelection,
        };
        const rpc = yield* f.rpc();
        f.rejectCreate();
        expect(
          yield* rpc[WS_METHODS.mtalkWorkstreamsLaunch](input).pipe(
            Effect.provide(f.services),
            Effect.flip,
          ),
        ).toMatchObject({ stage: "launch" });
        expect(f.db.lead("Goal")).toBeNull();
      } finally {
        f.db.close();
      }
    }),
);

it.effect("Workstream leads cannot answer or decline member questions", () =>
  Effect.gen(function* () {
    const f = fixture();
    try {
      const context: McpInvocationContext.McpInvocationScope = {
        environmentId: env,
        requestNamespace: "request-test",
        thread: {
          threadId: lead,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerSessionId: "provider",
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      };
      const result = yield* Effect.gen(function* () {
        const built = yield* ThreadToolkit;
        const { result } = yield* built
          .handle("t3_pending_request", {
            action: "respond",
            threadId: member,
            requestId: "request",
            answers: {},
          })
          .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
        return result;
      }).pipe(
        Effect.provide(McpToolAccess.HandlersLayer.layer(threadHandlers.layer)),
        Effect.provideService(McpInvocationContext.McpInvocationContext, context),
        Effect.provide(f.services),
      );
      expect(result).toMatchObject({
        code: "capability_denied",
        message: expect.stringContaining("Only Mark"),
      });
      expect(f.commands).toEqual([]);
    } finally {
      f.db.close();
    }
  }),
);

it.effect("replaces deleted or rejected-create claims through a compare-and-swap", () =>
  Effect.gen(function* () {
    for (const dead of ["deleted", "missing"]) {
      const f = fixture();
      try {
        f.db.claimLead("Goal", lead);
        const original = f.shells.get(lead)!;
        if (dead === "deleted") f.shells.set(lead, { ...original, deletedAt: epoch });
        else f.shells.delete(lead);
        const rpc = yield* f.rpc();
        const requested = ThreadId.make(`new-${dead}`);
        const result = yield* rpc[WS_METHODS.mtalkWorkstreamsLaunch]({
          name: "Goal",
          threadId: requested,
          messageId,
          text: "exact",
          projectId: original.projectId,
          modelSelection: original.modelSelection,
        }).pipe(Effect.provide(f.services));
        expect(result.threadId).toBe(requested);
        expect(f.db.lead("Goal")).toBe(requested);
      } finally {
        f.db.close();
      }
    }
  }),
);
it.effect(
  "start validates the most common local member project, tags at creation, and sends the user message first",
  () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const snapshot = f.db.snapshot("Goal")!;
        const member = snapshot.members[0]!;
        f.db.saveSnapshot({
          ...snapshot,
          members: [
            member,
            ...Array.from({ length: 2 }, () => ({
              ...member,
              projectId: ProjectId.make("majority"),
            })),
            ...Array.from({ length: 3 }, () => ({
              ...member,
              environmentId: remote,
              projectId: ProjectId.make("remote-project"),
            })),
          ],
        });
        yield* f.call("mtalk_workstream_start", { sourceMessageId: messageId, title: "New task" });
        const create = f.commands.find((c) => c.type === "thread.create");
        expect(create).toMatchObject({
          projectId: "majority",
          title: "New task",
          tags: ["ws:Goal"],
        });
        expect(create?.threadId).toMatch(/^ws:start:[a-f0-9]{24}$/);
        expect(f.commands.filter((c) => c.type === "message.dispatch")).toEqual([
          expect.objectContaining({
            threadId: create?.threadId,
            createdBy: "user",
            text: "  Keep exactly\nthese words  ",
            dispatchMode: { type: "queue_after_active" },
          }),
        ]);
        expect(f.sent).toEqual([]);
      } finally {
        f.db.close();
      }
    }),
);

it.effect("rename cycles use fresh operation receipts and retries preserve their identity", () =>
  Effect.gen(function* () {
    const f = fixture();
    try {
      f.db.claimLead("Goal", lead);
      const rpc = yield* f.rpc();
      for (const [index, from, to] of [
        [0, "Goal", "Renamed"],
        [1, "Renamed", "Goal"],
        [2, "Goal", "Renamed"],
      ] as const) {
        const input = { operationId: CommandId.make(`rename-${index}`), from, to, merge: false };
        yield* rpc[WS_METHODS.mtalkWorkstreamsRename](input).pipe(Effect.provide(f.services));
        const count = f.commands.length;
        yield* rpc[WS_METHODS.mtalkWorkstreamsRename](input).pipe(Effect.provide(f.services));
        expect(f.commands).toHaveLength(count);
        expect(f.db.lead(to)).toBe(lead);
        expect(f.shells.get(lead)?.tags).toEqual([`ws-lead:${to}`]);
      }
    } finally {
      f.db.close();
    }
  }),
);

it.effect("forward checks every live refusal, including state changing at dispatch", () =>
  Effect.gen(function* () {
    for (const racing of [false, true])
      for (const state of [
        "settled",
        "archived",
        "deleted",
        "missing",
        "approval",
        "question",
        "non-member",
      ]) {
        const f = fixture();
        try {
          const refuse = () => {
            const shell = f.shells.get(member)!;
            if (state === "missing") f.shells.delete(member);
            else
              f.shells.set(member, {
                ...shell,
                ...(state === "settled" ? { settledAt: epoch } : {}),
                ...(state === "archived" ? { archivedAt: epoch } : {}),
                ...(state === "deleted" ? { deletedAt: epoch } : {}),
                ...(["approval", "question"].includes(state)
                  ? {
                      pendingRuntimeRequest: {
                        kind: state === "approval" ? "approval" : "user_input",
                      } as never,
                    }
                  : {}),
                ...(state === "non-member" ? { tags: [] } : {}),
              });
          };
          if (racing) f.atDispatch(refuse);
          else refuse();
          expect(yield* f.call("mtalk_workstream_forward", forwardInput)).toMatchObject({
            status: "refused",
            reason: expect.any(String),
          });
          expect(f.commands).toEqual([]);
        } finally {
          f.db.close();
        }
      }
  }),
);

it.effect(
  "forwards exact attachments and ignores stale snapshot state in favor of live membership",
  () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const attachments = [
          { type: "image", id: "image", name: "photo.png", mimeType: "image/png", sizeBytes: 10 },
        ];
        f.setSource({ attachments });
        const snapshot = f.db.snapshot("Goal")!;
        f.db.saveSnapshot({
          ...snapshot,
          members: snapshot.members.map((m) => ({ ...m, state: "settled", reachable: false })),
        });
        expect(yield* f.call("mtalk_workstream_forward", forwardInput)).toMatchObject({
          status: "delivered",
        });
        expect(f.commands[0]).toMatchObject({
          attachments,
          createdBy: "user",
          text: "  Keep exactly\nthese words  ",
          explicitQueue: true,
        });
      } finally {
        f.db.close();
      }
    }),
);

it.effect("start falls back from a missing project and blank title, without a setup message", () =>
  Effect.gen(function* () {
    const f = fixture();
    try {
      f.setSource({ text: "" });
      expect(
        yield* f.call("mtalk_workstream_start", {
          sourceMessageId: messageId,
          title: "   ",
          projectRef: { environmentId: env, projectId: ProjectId.make("missing") },
        }),
      ).toMatchObject({ status: "delivered" });
      expect(f.commands[0]).toMatchObject({
        type: "thread.create",
        title: "Goal",
        tags: ["ws:Goal"],
        projectId: f.shells.get(member)!.projectId,
      });
      expect(f.commands[1]).toMatchObject({
        type: "message.dispatch",
        createdBy: "user",
        text: "",
      });
    } finally {
      f.db.close();
    }
  }),
);

it.effect("partial first launch keeps a replay-safe first message for Retry", () =>
  Effect.gen(function* () {
    const f = fixture();
    try {
      f.shells.delete(lead);
      const input = {
        name: "Goal",
        threadId: lead,
        messageId,
        text: "  Keep my draft\n",
        projectId: ProjectId.make("project"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      };
      const rpc = yield* f.rpc();
      f.failFirst(true);
      expect(
        yield* rpc[WS_METHODS.mtalkWorkstreamsLaunch](input).pipe(
          Effect.provide(f.services),
          Effect.flip,
        ),
      ).toMatchObject({ stage: "launch" });
      expect(f.db.lead("Goal")).toBe(lead);
      f.failFirst(false);
      yield* rpc[WS_METHODS.mtalkWorkstreamsLaunch](input).pipe(Effect.provide(f.services));
      expect(f.sent.filter((s) => s.createdBy === "user")).toEqual([
        expect.objectContaining({ text: input.text, messageId }),
      ]);
    } finally {
      f.db.close();
    }
  }),
);

it.effect(
  "lead queue writes, interrupts, and responses are refused before local or peer forwarding",
  () =>
    Effect.gen(function* () {
      for (const environmentId of [env, remote])
        for (const action of [
          "edit",
          "cancel",
          "reorder",
          "promote_to_steer",
          "interrupt",
          "respond",
        ]) {
          const f = fixture();
          try {
            const context: McpInvocationContext.McpInvocationScope = {
              environmentId: env,
              requestNamespace: "guard-test",
              thread: {
                threadId: lead,
                providerInstanceId: ProviderInstanceId.make("codex"),
                providerSessionId: "provider",
              },
              client: undefined,
              capabilities: new Set(["orchestration"]),
              issuedAt: 0,
            };
            const input = {
              environmentId,
              threadId: member,
              action,
              queuedRunId: RunId.make("queued"),
              targetRunId: RunId.make("target"),
              beforeRunId: null,
              text: "replacement",
              requestId: "request",
              answers: {},
            };
            const result =
              action === "interrupt"
                ? yield* Effect.gen(function* () {
                    const built = yield* OrchestratorToolkit;
                    const { result } = yield* built
                      .handle("t3_thread_interrupt", input as never)
                      .pipe(
                        Stream.unwrap,
                        Stream.run(Sink.last()),
                        Effect.flatMap(Effect.fromOption),
                      );
                    return result;
                  }).pipe(
                    Effect.provide(McpToolAccess.HandlersLayer.layer(orchestratorHandlers.layer)),
                    Effect.provideService(McpInvocationContext.McpInvocationContext, context),
                    Effect.provide(f.services),
                  )
                : yield* Effect.gen(function* () {
                    const built = yield* ThreadToolkit;
                    const { result } = yield* built
                      .handle(
                        action === "respond" ? "t3_pending_request" : "t3_queue",
                        input as never,
                      )
                      .pipe(
                        Stream.unwrap,
                        Stream.run(Sink.last()),
                        Effect.flatMap(Effect.fromOption),
                      );
                    return result;
                  }).pipe(
                    Effect.provide(McpToolAccess.HandlersLayer.layer(threadHandlers.layer)),
                    Effect.provideService(McpInvocationContext.McpInvocationContext, context),
                    Effect.provide(f.services),
                  );
            expect(result).toMatchObject({
              code: "capability_denied",
              message: expect.stringContaining("Only Mark"),
            });
            expect(f.commands).toEqual([]);
          } finally {
            f.db.close();
          }
        }
    }),
);

it.effect("live canonical membership wins over stale tags and launch inheritance", () =>
  Effect.gen(function* () {
    for (const racing of [false, true])
      for (const launched of [false, true])
        for (const tags of [
          ["ws~:Goal", "ws:Other"],
          ["ws:Goal", "ws:-"],
          ["ws:Goal", "ws:Other"],
          ["ws:Other"],
          ["ws:-"],
          ["ws~:Goal", "ws~:Other"],
          [],
        ]) {
          const f = fixture();
          try {
            if (launched) f.launchedMember();
            const retag = () => f.shells.set(member, { ...f.shells.get(member)!, tags });
            if (racing) f.atDispatch(retag);
            else retag();
            const inherited = launched && tags.length === 0;
            expect(yield* f.call("mtalk_workstream_forward", forwardInput)).toMatchObject({
              status: inherited ? "delivered" : "refused",
            });
            expect(f.commands.filter((c) => c.type === "message.dispatch")).toHaveLength(
              inherited ? 1 : 0,
            );
          } finally {
            f.db.close();
          }
        }
  }),
);
