import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  MTALK_FLEET_AUTH_EXCHANGE_ROUTE,
  MTALK_FLEET_FEED_ROUTE,
  type FleetFeedPayload,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerRequest } from "effect/http";
import { describe, expect, it } from "@effect/vitest";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as FleetFeedHttp from "../fleet/FleetFeedHttp.ts";
import * as FleetService from "../fleet/FleetService.ts";
import * as FleetAuthHttp from "./FleetAuthHttp.ts";
import * as FleetProfileService from "./FleetProfileService.ts";
import { FeedTokenStore } from "./feedTokens.ts";

const peer = EnvironmentId.make("peer");
const NOW = Date.UTC(2026, 11, 8);
const feed: FleetFeedPayload = {
  environmentId: peer,
  label: "Peer",
  generatedAt: "2026-12-08T00:00:00.000Z",
  nextCursor: null,
  threads: [],
  items: [],
  repos: [],
};

const layerEnvironmentAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "mtalk-feed-auth-test-" })),
);

function makeApp() {
  const tokens = new FeedTokenStore();
  const profile = Layer.mock(FleetProfileService.FleetProfileService)({
    verifyOwnerToken: (token) =>
      Effect.succeed(
        token === "owner-token"
          ? { ok: true as const, ownerGithubId: 1, ownerLogin: "example" }
          : {
              ok: false as const,
              status: 403 as const,
              code: "github_user_mismatch" as const,
              message: "Not the owner.",
            },
      ),
    issueFeedToken: Effect.sync(() => {
      const issued = tokens.issue(NOW);
      return {
        token: issued.token,
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(issued.expiresAtMs)),
      };
    }),
    verifyFeedToken: (token) => Effect.sync(() => tokens.verify(token, NOW)),
  });
  const fleet = Layer.mock(FleetService.FleetService)({
    getLocalFeed: () => Effect.succeed(feed),
  });
  const app = Layer.mergeAll(FleetAuthHttp.layer, FleetFeedHttp.layer).pipe(
    Layer.provide(profile),
    Layer.provide(fleet),
    Layer.provideMerge(
      Layer.mock(ServerEnvironment.ServerEnvironment)({ getEnvironmentId: Effect.succeed(peer) }),
    ),
    Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
    Layer.provideMerge(layerEnvironmentAuth),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
  );
  return HttpRouter.toWebHandler(app, { disableLogger: true });
}

const exchange = (handler: (request: Request) => Promise<Response>, body: unknown) =>
  handler(
    new Request(`https://peer.example${MTALK_FLEET_AUTH_EXCHANGE_ROUTE}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
const readFeed = (handler: (request: Request) => Promise<Response>, token?: string) =>
  handler(
    new Request(`https://peer.example${MTALK_FLEET_FEED_ROUTE}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    }),
  );

describe("read-only fleet feed credential", () => {
  it("is issued only to the GitHub owner and admits the feed route", async () => {
    const { handler, dispose } = makeApp();
    try {
      const refused = await exchange(handler, { githubAccessToken: "other", purpose: "feed" });
      expect(refused.status).toBe(403);

      const issued = await exchange(handler, {
        githubAccessToken: "owner-token",
        purpose: "feed",
      });
      expect(issued.status).toBe(200);
      const body = (await issued.json()) as { environmentId: string; pairingCode: string };
      expect(body.environmentId).toBe(peer);
      expect(body.pairingCode).toMatch(/^mtalk-feed-/);

      const ok = await readFeed(handler, body.pairingCode);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ environmentId: peer, label: "Peer" });

      expect((await readFeed(handler)).status).toBe(401);
      expect((await readFeed(handler, `${body.pairingCode}x`)).status).toBe(401);
    } finally {
      await dispose();
    }
  });

  it.effect("is refused by HTTP API, WebSocket and MCP authentication", () =>
    Effect.gen(function* () {
      const token = new FeedTokenStore().issue(NOW).token;
      const bearer = HttpServerRequest.fromWeb(
        new Request("https://peer.example/api/environment", {
          headers: { authorization: `Bearer ${token}` },
        }),
      );
      const websocket = HttpServerRequest.fromWeb(
        new Request(`https://peer.example/ws?wsTicket=${encodeURIComponent(token)}`, {
          headers: { authorization: `Bearer ${token}` },
        }),
      );
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const results = yield* Effect.all([
        auth.authenticateHttpRequest(bearer).pipe(Effect.result),
        auth.authenticateWebSocketUpgrade(websocket, "rpc").pipe(Effect.result),
        auth.authenticateMcpClient(bearer).pipe(Effect.result),
      ]);
      expect(
        results.map((result) => (result._tag === "Failure" ? result.failure._tag : "Success")),
      ).toEqual([
        "ServerAuthInvalidCredentialError",
        "ServerAuthInvalidCredentialError",
        "ServerAuthInvalidCredentialError",
      ]);
    }).pipe(
      Effect.provide(
        layerEnvironmentAuth.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
        ),
      ),
      Effect.scoped,
    ),
  );
});
