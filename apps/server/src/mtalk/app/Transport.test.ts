import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  AuthAccessWriteScope,
  AuthSettingsWriteScope,
  AuthProvidersManageScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  EnvironmentId,
  MtalkConfigUpdateResult,
  ProviderInstanceId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import { McpSchema, McpServer } from "effect/ai";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as McpHttp from "../../mcp/McpHttpServer.ts";
import * as Invocation from "../../mcp/McpInvocationContext.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as AppHttp from "./AppHttp.ts";
import * as AppMcp from "./AppMcpToolkit.ts";
import { configSessionCaller } from "./MtalkConfigService.ts";
import { appTestLayer } from "./App.testkit.ts";

const decodeUpdate = Schema.decodeUnknownSync(MtalkConfigUpdateResult);
const decodeUpdateJson = Schema.decodeUnknownSync(Schema.fromJsonString(MtalkConfigUpdateResult));
const scopes = [
  AuthSettingsWriteScope,
  AuthProvidersManageScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthAccessWriteScope,
];
it("reserves config approvals for interactive sessions with confirm access", () => {
  const session = { sessionId: AuthSessionId.make("app"), subject: "browser", scopes };
  expect(configSessionCaller(session).human).toBe(true);
  expect(configSessionCaller({ ...session, subject: "cli" }).human).toBe(false);
  expect(
    configSessionCaller({ ...session, subject: "cli-issued-session", isBot: true }).human,
  ).toBe(false);
  expect(configSessionCaller({ ...session, isBot: true }).human).toBe(false);
  expect(configSessionCaller({ ...session, scopes: [AuthOrchestrationReadScope] }).human).toBe(
    false,
  );
});

const httpLayer = AppHttp.layer.pipe(
  Layer.provide(appTestLayer),
  Layer.provide(
    Layer.mock(EnvironmentAuth.EnvironmentAuth)({
      authenticateHttpRequest: (request) =>
        request.headers.authorization === undefined
          ? Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError({}))
          : Effect.succeed({
              sessionId: AuthSessionId.make("app-cli-test"),
              subject: request.headers.authorization === "Bearer mcp" ? "mcp-client" : "cli",
              method: "bearer-access-token",
              scopes:
                request.headers.authorization === "Bearer narrow"
                  ? [AuthOrchestrationReadScope]
                  : scopes,
            }),
    }),
  ),
);
it("owner CLI HTTP route checks credentials, audience, scope and origin before mutating", async () => {
  const { handler, dispose } = HttpRouter.toWebHandler(httpLayer, { disableLogger: true });
  try {
    const request = (authorization?: string, origin?: string) =>
      new Request("http://app.test/api/mtalk/app/command", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(authorization ? { authorization } : {}),
          ...(origin ? { origin } : {}),
        },
        body: JSON.stringify({
          operation: "update",
          payload: { scope: "serverSettings", path: "keepAwakeWhileAgentsWork", value: false },
        }),
      });
    expect((await handler(request())).status).toBe(401);
    expect((await handler(request("Bearer mcp"))).status).toBe(403);
    expect((await handler(request("Bearer narrow"))).status).toBe(403);
    expect((await handler(request("Bearer owner", "https://foreign.test"))).status).toBe(403);
    expect((await handler(request("Bearer owner"))).status).toBe(200);
  } finally {
    await dispose();
  }
});
it("owner CLI transport applies tier 1, stages tier 2 without token, refuses CLI tier-2 confirm, and validates/searches", async () => {
  const { handler, dispose } = HttpRouter.toWebHandler(httpLayer, { disableLogger: true });
  try {
    const post = (operation: string, payload: unknown) =>
      handler(
        new Request("http://app.test/api/mtalk/app/command", {
          method: "POST",
          headers: { authorization: "Bearer owner", "content-type": "application/json" },
          body: JSON.stringify({ operation, payload }),
        }),
      );
    const call = async (operation: string, payload: unknown) => {
      const response = await post(operation, payload);
      expect(response.status).toBe(200);
      return (await response.json()) as unknown;
    };
    // Tier 1 applies and can be undone via CLI.
    const tier1 = decodeUpdate(
      await call("update", {
        scope: "serverSettings",
        path: "keepAwakeWhileAgentsWork",
        value: false,
      }),
    );
    expect(tier1.status).toBe("applied");
    if (tier1.status !== "applied") throw new Error("Expected applied");
    expect(
      await call("read", { scope: "serverSettings", path: "keepAwakeWhileAgentsWork" }),
    ).toMatchObject({ value: false });
    await call("revert", { changeId: tier1.change.changeId });
    expect(
      await call("read", { scope: "serverSettings", path: "keepAwakeWhileAgentsWork" }),
    ).toMatchObject({ value: true });

    // Tier 2 stages a pending preview WITHOUT confirmationToken, and CLI confirm is refused (403).
    const staged = decodeUpdate(
      await call("update", { scope: "serverSettings", path: "workflowsEnabled", value: true }),
    );
    expect(staged.status).toBe("pending");
    if (staged.status !== "pending") throw new Error("Expected preview");
    expect(staged.pending.confirmationToken).toBeUndefined();
    const cliConfirm = await post("confirm", {
      pendingId: staged.pending.pendingId,
      confirmationToken: "forged-token",
    });
    expect(cliConfirm.status).toBe(403);
    expect(await call("changes", {})).toMatchObject({
      pending: [
        expect.objectContaining({
          pendingId: staged.pending.pendingId,
        }),
      ],
    });
    expect(await call("validate", {})).toEqual({ valid: true });
    expect(await call("schema", { scope: "keybindings" })).toHaveProperty("schemas.keybindings");
    expect(
      await call("schema", { scope: "serverSettings", path: "keepAwakeWhileAgentsWork" }),
    ).toHaveProperty("schemas");
    expect(await call("docsSearch", { query: "BigQuery" })).toHaveProperty("matches");
  } finally {
    await dispose();
  }
});

const mcpLayer = McpHttp.toolkitRegistration(AppMcp.AppToolkit, AppMcp.handlersLayer).pipe(
  Layer.provideMerge(McpHttp.layerInProcessMcpServer),
  Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
  Layer.provide(appTestLayer),
  Layer.provide(Layer.mock(Threads.ThreadManagementService)({})),
);
const readonlyLinked: Invocation.McpInvocationScope = {
  environmentId: EnvironmentId.make("test-env"),
  requestNamespace: "test",
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  thread: undefined,
  client: { sessionId: "linked-test", label: "Peer", access: "read-only", linked: true },
};
const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  },
  getClient: Effect.die("unused"),
});
it.effect("linked read-only MCP clients can list the journal but cannot undo or write", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const list = yield* server.callTool({
      name: "mtalk_config_changes",
      arguments: { action: "list" },
    });
    expect(list.isError).not.toBe(true);
    const read = yield* server.callTool({
      name: "mtalk_config_read",
      arguments: { scope: "keybindings" },
    });
    expect(read.isError).not.toBe(true);
    const undo = yield* server.callTool({
      name: "mtalk_config_changes",
      arguments: { action: "revert", changeId: "any" },
    });
    expect(undo.isError).toBe(true);
    const write = yield* server.callTool({
      name: "mtalk_config_update",
      arguments: { action: "update", scope: "keybindings", value: [] },
    });
    expect(write.isError).toBe(true);
  }).pipe(
    Effect.provide(mcpLayer),
    Effect.provideService(Invocation.McpInvocationContext, readonlyLinked),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  ),
);

const liveFullAccessThreadId = ThreadId.make("thread-live-app-test");
const liveFullAccessProvider = ProviderInstanceId.make("claudeAgent");
const liveMcpLayer = McpHttp.toolkitRegistration(AppMcp.AppToolkit, AppMcp.handlersLayer).pipe(
  Layer.provideMerge(McpHttp.layerInProcessMcpServer),
  Layer.provide(
    Layer.mock(SecretRequests.SecretRequests)({
      check: () => Effect.void,
      consume: () => Effect.succeed("fixture-usage-value"),
    }),
  ),
  Layer.provide(appTestLayer),
  Layer.provide(
    Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: () =>
        Effect.succeed({
          id: liveFullAccessThreadId,
          projectId: ProjectId.make("test-project"),
          archivedAt: null,
          deletedAt: null,
          activeRunId: RunId.make("run-live-1"),
          providerInstanceId: liveFullAccessProvider,
          runtimeMode: "full-access",
          interactionMode: "default",
          pendingBackgroundTasks: [],
        } as unknown as Awaited<
          Effect.Success<ReturnType<Threads.ThreadManagementService["Service"]["getThreadShell"]>>
        >),
    }),
  ),
);
const liveFullAccessScope: Invocation.McpInvocationScope = {
  environmentId: EnvironmentId.make("test-env"),
  requestNamespace: "test",
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  thread: {
    threadId: liveFullAccessThreadId,
    providerSessionId: "session-live-1",
    providerInstanceId: liveFullAccessProvider,
  },
  client: undefined,
};
it.effect(
  "MCP tier-2 confirm requires owner approval and leaves pending change intact when approval is unavailable",
  () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const staged = yield* server.callTool({
        name: "mtalk_config_update",
        arguments: {
          action: "update",
          scope: "serverSettings",
          path: "workflowsEnabled",
          value: true,
        },
      });
      expect(staged.isError).not.toBe(true);
      const parsedStage = decodeUpdateJson(
        staged.content[0]?.type === "text" ? staged.content[0].text : "",
      );
      expect(parsedStage.status).toBe("pending");
      if (parsedStage.status !== "pending") throw new Error("Expected pending");
      expect(parsedStage.pending.confirmationToken).toBeUndefined();

      const secretRef = "secret-ref:" + "a".repeat(32);
      const source = yield* server.callTool({
        name: "mtalk_config_update",
        arguments: {
          action: "update",
          scope: "serverSettings",
          path: "usageLimitSources.test",
          value: {
            kind: "cliproxy",
            url: "https://hub.test",
            managementKey: { secretRef },
          },
        },
      });
      expect(JSON.stringify(source.content)).not.toContain(secretRef);
      const usage = decodeUpdateJson(
        source.content[0]?.type === "text" ? source.content[0].text : "",
      );
      if (usage.status !== "pending") throw new Error("Expected usage preview");
      const denied = yield* server.callTool({
        name: "mtalk_config_update",
        arguments: { action: "confirm", pendingId: usage.pending.pendingId },
      });
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied.content)).toContain("Recent changes");
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.showsApprovalRequests(liveFullAccessProvider);
      const approve = (recordOwnerAnswer: boolean) =>
        server
          .callTool({
            name: "mtalk_config_update",
            arguments: { action: "confirm", pendingId: usage.pending.pendingId },
          })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, {
              ...mcpClient,
              clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
              getClient: Effect.succeed({
                elicit: ({ message }: { message: string }) =>
                  Effect.gen(function* () {
                    expect(message).toContain("https://hub.test");
                    expect(message).not.toContain(secretRef);
                    if (recordOwnerAnswer)
                      yield* sessions.answerApprovalRequests(liveFullAccessThreadId, message, true);
                    return { action: "accept", content: {} };
                  }),
              }) as unknown as typeof mcpClient.getClient,
            }),
          );
      expect((yield* approve(false)).isError).toBe(true);
      const accepted = yield* approve(true);
      expect(accepted.isError).not.toBe(true);
      expect(JSON.stringify(accepted.content)).not.toContain("fixture-usage-value");
      expect((yield* approve(true)).isError).toBe(true);
      // Client has no elicitation capability, so ClientInput.askApproval returns "unavailable".
      const confirm = yield* server.callTool({
        name: "mtalk_config_update",
        arguments: { action: "confirm", pendingId: parsedStage.pending.pendingId },
      });
      expect(confirm.isError).toBe(true);
      const confirmText = confirm.content[0]?.type === "text" ? confirm.content[0].text : "";
      expect(confirmText).toContain("No owner approval");

      // Pending change must remain unconsumed and setting unchanged.
      const readAfter = yield* server.callTool({
        name: "mtalk_config_read",
        arguments: { scope: "serverSettings", path: "workflowsEnabled" },
      });
      expect(readAfter.content[0]?.type === "text" ? readAfter.content[0].text : "").toContain(
        '"value":false',
      );
      const changesAfter = yield* server.callTool({
        name: "mtalk_config_changes",
        arguments: { action: "list" },
      });
      expect(
        changesAfter.content[0]?.type === "text" ? changesAfter.content[0].text : "",
      ).toContain(parsedStage.pending.pendingId);
    }).pipe(
      Effect.provide(
        liveMcpLayer.pipe(
          Layer.provideMerge(McpProviderSessions.layer),
          Layer.provideMerge(NodeCrypto.layer),
        ),
      ),
      Effect.provideService(Invocation.McpInvocationContext, liveFullAccessScope),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    ),
);
