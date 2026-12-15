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
  ProjectId,
  ProviderInstanceId,
  RunId,
  SecretRef,
  SecretRequestError,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import { McpSchema, McpServer } from "effect/ai";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as McpHttp from "../../mcp/McpHttpServer.ts";
import * as Invocation from "../../mcp/McpInvocationContext.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as Settings from "../../serverSettings.ts";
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
it("owner CLI transport applies settings directly including usage hubs with secrets, and reverts cleanly", async () => {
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

    const pref = decodeUpdate(
      await call("update", {
        scope: "serverSettings",
        path: "keepAwakeWhileAgentsWork",
        value: false,
      }),
    );
    expect(pref.status).toBe("applied");
    if (pref.status !== "applied") throw new Error("Expected applied");
    await call("revert", { changeId: pref.change.changeId });
    expect(
      await call("read", { scope: "serverSettings", path: "keepAwakeWhileAgentsWork" }),
    ).toMatchObject({ value: true });

    // Previously Tier-2 settings and usage hubs with secrets apply directly via CLI.
    const wf = decodeUpdate(
      await call("update", { scope: "serverSettings", path: "workflowsEnabled", value: true }),
    );
    expect(wf.status).toBe("applied");
    if (wf.status !== "applied") throw new Error("Expected applied");
    await call("revert", { changeId: wf.change.changeId });

    const rawKey = "cli-ec2-management-key-secret";
    const hub = decodeUpdate(
      await call("updateWithSecrets", {
        scope: "serverSettings",
        path: "usageLimitSources.hamming-codex-ec2",
        value: {
          kind: "cliproxy",
          label: "Hamming Codex (EC2)",
          url: "http://127.0.0.1:18317",
          managementKey: rawKey,
          enabled: true,
        },
        secretPaths: ["managementKey"],
      }),
    );
    expect(hub.status).toBe("applied");
    expect(JSON.stringify(hub)).not.toContain(rawKey);
    expect(
      await call("read", {
        scope: "serverSettings",
        path: "usageLimitSources.hamming-codex-ec2",
      }),
    ).toMatchObject({
      value: {
        kind: "cliproxy",
        label: "Hamming Codex (EC2)",
        url: "http://127.0.0.1:18317",
        managementKey: { stored: true },
        enabled: true,
      },
    });
    if (hub.status !== "applied") throw new Error("Expected applied");
    await call("revert", { changeId: hub.change.changeId });
    expect(await call("read", { scope: "serverSettings", path: "usageLimitSources" })).toEqual({
      scope: "serverSettings",
      value: {},
    });

    expect(await call("validate", {})).toEqual({ valid: true });
    expect(await call("schema", { scope: "keybindings" })).toHaveProperty("schemas.keybindings");
    expect(
      await call("schema", { scope: "serverSettings", path: "keepAwakeWhileAgentsWork" }),
    ).toHaveProperty("schemas");
    expect(await call("docsSearch", { query: "MagicDNS" })).toHaveProperty("matches");
  } finally {
    await dispose();
  }
});

const mcpLayer = McpHttp.toolkitRegistration(AppMcp.AppToolkit, AppMcp.handlersLayer).pipe(
  Layer.provideMerge(McpHttp.layerInProcessMcpServer),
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
const liveProjectId = ProjectId.make("project-live-app-test");
const liveFullAccessProvider = ProviderInstanceId.make("claudeAgent");
const validSecretRef = SecretRef.make("secret-ref:0123456789abcdef0123456789abcdef");
const liveMcpLayer = McpHttp.toolkitRegistration(AppMcp.AppToolkit, AppMcp.handlersLayer).pipe(
  Layer.provideMerge(McpHttp.layerInProcessMcpServer),
  Layer.provideMerge(appTestLayer),
  Layer.provide(
    Layer.mock(SecretRequests.SecretRequests)({
      consumeMany: ({ refs, projectId }) =>
        refs.every((ref) => ref === validSecretRef) && projectId === liveProjectId
          ? Effect.succeed(new Map([[validSecretRef, "mcp-secret-from-request-secret"]]))
          : Effect.fail(new SecretRequestError({ reason: "ref_unavailable" })),
    }),
  ),
  Layer.provide(
    Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: () =>
        Effect.succeed({
          id: liveFullAccessThreadId,
          projectId: liveProjectId,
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
  "MCP mtalk_config_update applies directly and consumes secretRef from request_secret without leaking it",
  () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const settingsService = yield* Settings.ServerSettingsService;
      const updated = yield* server.callTool({
        name: "mtalk_config_update",
        arguments: {
          action: "update",
          scope: "serverSettings",
          path: "workflowsEnabled",
          value: true,
        },
      });
      expect(updated.isError).not.toBe(true);
      const parsed = decodeUpdateJson(
        updated.content[0]?.type === "text" ? updated.content[0].text : "",
      );
      expect(parsed.status).toBe("applied");

      const hub = yield* server.callTool({
        name: "mtalk_config_update",
        arguments: {
          action: "update",
          scope: "serverSettings",
          path: "usageLimitSources.hamming-codex-ec2",
          value: {
            kind: "cliproxy",
            label: "Hamming Codex (EC2)",
            url: "http://127.0.0.1:18317",
            managementKey: { secretRef: validSecretRef },
            enabled: true,
          },
        },
      });
      expect(hub.isError).not.toBe(true);
      const hubText = hub.content[0]?.type === "text" ? hub.content[0].text : "";
      expect(hubText).not.toContain("mcp-secret-from-request-secret");
      expect(decodeUpdateJson(hubText).status).toBe("applied");

      const materialized = yield* settingsService.getSettings;
      expect(materialized.usageLimitSources["hamming-codex-ec2" as never]).toMatchObject({
        managementKey: "mcp-secret-from-request-secret",
      });
    }).pipe(
      Effect.provide(liveMcpLayer),
      Effect.provideService(Invocation.McpInvocationContext, liveFullAccessScope),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    ),
);
