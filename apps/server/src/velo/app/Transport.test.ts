import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  AuthAccessWriteScope,
  AuthSettingsWriteScope,
  AuthProvidersManageScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  EnvironmentId,
  VeloConfigUpdateResult,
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
import { withLegacyVeloRpcAliases } from "../../ws.ts";
import * as AppHttp from "./AppHttp.ts";
import * as AppMcp from "./AppMcpToolkit.ts";
import { configSessionCaller } from "./VeloConfigService.ts";
import { appTestLayer } from "./App.testkit.ts";

const decodeUpdate = Schema.decodeUnknownSync(VeloConfigUpdateResult);
const decodeUpdateJson = Schema.decodeUnknownSync(Schema.fromJsonString(VeloConfigUpdateResult));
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
    const request = (authorization?: string, origin?: string, route = "/api/velo/app/command") =>
      new Request(`http://app.test${route}`, {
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
    // Legacy alias keeps working with identical auth/origin guards for rolling upgrades.
    expect(
      (await handler(request("Bearer owner", undefined, "/api/mtalk/app/command"))).status,
    ).toBe(200);
    expect((await handler(request(undefined, undefined, "/api/mtalk/app/command"))).status).toBe(
      401,
    );
  } finally {
    await dispose();
  }
});
it("owner CLI transport applies settings directly including usage hubs with secrets, and reverts cleanly", async () => {
  const { handler, dispose } = HttpRouter.toWebHandler(httpLayer, { disableLogger: true });
  try {
    const post = (operation: string, payload: unknown) =>
      handler(
        new Request("http://app.test/api/velo/app/command", {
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
      name: "velo_config_changes",
      arguments: { action: "list" },
    });
    expect(list.isError).not.toBe(true);
    const read = yield* server.callTool({
      name: "velo_config_read",
      arguments: { scope: "keybindings" },
    });
    expect(read.isError).not.toBe(true);
    const undo = yield* server.callTool({
      name: "velo_config_changes",
      arguments: { action: "revert", changeId: "any" },
    });
    expect(undo.isError).toBe(true);
    const write = yield* server.callTool({
      name: "velo_config_update",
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
  "MCP velo_config_update applies directly and consumes secretRef from request_secret without leaking it",
  () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const settingsService = yield* Settings.ServerSettingsService;
      const updated = yield* server.callTool({
        name: "velo_config_update",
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
        name: "velo_config_update",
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

it.effect(
  "withLegacyVeloRpcAliases rewrites mtalk.* requests, translates Velo*Error tags, and projects legacy settings for old clients",
  () =>
    Effect.gen(function* () {
      const seen: Array<{ readonly _tag: string; readonly tag?: string }> = [];
      const sent: Array<unknown> = [];
      const fakeProtocol = {
        run: (write: (clientId: number, message: unknown) => Effect.Effect<void>) =>
          Effect.gen(function* () {
            yield* write(1, { _tag: "Request", id: "1", tag: "mtalk.config.read", payload: {} });
            yield* write(1, { _tag: "Request", id: "2", tag: "mtalk.fleet.status", payload: {} });
            yield* write(1, { _tag: "Request", id: "3", tag: "velo.fleet.status", payload: {} });
            yield* write(1, { _tag: "Request", id: "4", tag: "server.getConfig", payload: {} });
            yield* write(1, { _tag: "Ping" });
          }),
        disconnects: {} as never,
        send: (_clientId: number, response: unknown) =>
          Effect.sync(() => {
            sent.push(response);
          }),
        end: () => Effect.void,
        clientIds: Effect.succeed(new Set([1])),
        initialMessage: Effect.undefined,
        supportsAck: true,
        supportsTransferables: false,
        supportsSpanPropagation: false,
      } as unknown as Parameters<typeof withLegacyVeloRpcAliases>[0];

      const wrapped = withLegacyVeloRpcAliases(fakeProtocol, { legacyClient: true });
      yield* wrapped
        .run((_clientId, message) =>
          Effect.sync(() => {
            seen.push(message as { readonly _tag: string; readonly tag?: string });
          }),
        )
        .pipe(Effect.asVoid);

      expect(seen.map((m) => (m._tag === "Request" ? m.tag : m._tag))).toEqual([
        "velo.config.read",
        "velo.fleet.status",
        "velo.fleet.status",
        "server.getConfig",
        "Ping",
      ]);

      // Error reply to legacy request 1 rewrites VeloConfigError -> MtalkConfigError.
      yield* wrapped.send(1, {
        _tag: "Exit",
        requestId: "1",
        exit: {
          _tag: "Failure",
          cause: [
            { _tag: "Fail", error: { _tag: "VeloConfigError", code: "invalid", message: "bad" } },
          ],
        },
      } as never);
      // Error reply to canonical request 3 keeps VeloConfigError unchanged.
      yield* wrapped.send(1, {
        _tag: "Exit",
        requestId: "3",
        exit: {
          _tag: "Failure",
          cause: [
            { _tag: "Fail", error: { _tag: "VeloConfigError", code: "invalid", message: "bad" } },
          ],
        },
      } as never);
      // Config reply to legacy client request 4 projects velo* settings onto mtalk* keys on wire.
      yield* wrapped.send(1, {
        _tag: "Exit",
        requestId: "4",
        exit: {
          _tag: "Success",
          value: { settings: { veloHubRoutingPaused: true, veloReviewGateRepository: "acme/app" } },
        },
      } as never);

      expect(sent[0]).toMatchObject({
        exit: { cause: [{ error: { _tag: "MtalkConfigError" } }] },
      });
      expect(sent[1]).toMatchObject({
        exit: { cause: [{ error: { _tag: "VeloConfigError" } }] },
      });
      expect(sent[2]).toMatchObject({
        exit: {
          value: {
            settings: {
              veloHubRoutingPaused: true,
              mtalkHubRoutingPaused: true,
              veloReviewGateRepository: "acme/app",
              mtalkReviewGateRepository: "acme/app",
            },
          },
        },
      });
    }),
);

it("owner CLI HTTP route normalizes legacy mtalk* serverSettings paths before validation", async () => {
  const { handler, dispose } = HttpRouter.toWebHandler(httpLayer, { disableLogger: true });
  try {
    const updateRes = await handler(
      new Request("http://app.test/api/mtalk/app/command", {
        method: "POST",
        headers: { authorization: "Bearer owner", "content-type": "application/json" },
        body: JSON.stringify({
          operation: "update",
          payload: { scope: "serverSettings", path: "mtalkHubRoutingPaused", value: true },
        }),
      }),
    );
    expect(updateRes.status).toBe(200);
    const readRes = await handler(
      new Request("http://app.test/api/velo/app/command", {
        method: "POST",
        headers: { authorization: "Bearer owner", "content-type": "application/json" },
        body: JSON.stringify({
          operation: "read",
          payload: { scope: "serverSettings", path: "mtalkHubRoutingPaused" },
        }),
      }),
    );
    expect(readRes.status).toBe(200);
    expect(await readRes.json()).toMatchObject({ value: true });
  } finally {
    await dispose();
  }
});
