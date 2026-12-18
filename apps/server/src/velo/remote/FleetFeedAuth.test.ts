import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  VELO_FLEET_AUTH_EXCHANGE_ROUTE,
  VELO_FLEET_FEED_ROUTE,
  VELO_FLEET_USAGE_ROUTE,
  VELO_FLEET_REPOS_ROUTE,
  VELO_FLEET_SEARCH_ROUTE,
  type FleetFeedPayload,
  type FleetSearchInput,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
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
import * as UsageGathering from "../usage/UsageGathering.ts";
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

/** Test-only routes that ask this app's own EnvironmentAuth about a bearer. */
const authProbeRoutes = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    "/test/auth-probe",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const token = request.headers.authorization?.replace(/^Bearer\s+/i, "") ?? "";
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const websocket = HttpServerRequest.fromWeb(
        new Request(`https://peer.example/ws?wsTicket=${encodeURIComponent(token)}`, {
          headers: { authorization: `Bearer ${token}` },
        }),
      );
      const outcome = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.match({ onFailure: (error) => error._tag, onSuccess: () => "Success" }));
      return HttpServerResponse.jsonUnsafe({
        http: yield* outcome(auth.authenticateHttpRequest(request)),
        websocket: yield* outcome(auth.authenticateWebSocketUpgrade(websocket, "rpc")),
        mcp: yield* outcome(auth.authenticateMcpClient(request)),
        pairing: yield* outcome(
          auth.exchangeBootstrapCredentialForAccessToken(token, undefined, {
            deviceType: "desktop",
          }),
        ),
      });
    }),
  ),
  HttpRouter.add(
    "POST",
    "/test/peer-link-session",
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const session = yield* auth.issueMcpClientSession({
        label: "Velo · Search Host",
        access: "read-only",
        peerLink: true,
        client: { deviceType: "desktop" },
      });
      return HttpServerResponse.jsonUnsafe({ token: session.token });
    }),
  ),
  HttpRouter.add(
    "GET",
    "/test/pairing-links",
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const links = yield* auth.listPairingLinks();
      return HttpServerResponse.jsonUnsafe({ count: links.length });
    }),
  ),
);

function makeApp(
  options: {
    readonly linkedEnvironmentsEnabled?: boolean;
    readonly fenceHolds?: () => boolean;
    readonly verifyOwnerToken?: FleetProfileService.FleetProfileServiceShape["verifyOwnerToken"];
  } = {},
) {
  const tokens = new FeedTokenStore();
  const searches: FleetSearchInput[] = [];
  const profile = Layer.mock(FleetProfileService.FleetProfileService)({
    verifyOwnerToken:
      options.verifyOwnerToken ??
      ((token) =>
        Effect.succeed(
          token === "owner-token"
            ? {
                ok: true as const,
                ownerGithubId: 1,
                ownerLogin: "example",
                fence: { ownerGithubId: 1, authGeneration: 0 },
              }
            : {
                ok: false as const,
                status: 403 as const,
                code: "github_user_mismatch" as const,
                message: "Not the owner.",
              },
        )),
    checkAuthFence: () => Effect.sync(() => options.fenceHolds?.() ?? true),
    issueFeedToken: () =>
      Effect.sync(() => {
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
    searchLocalIndex: (input) =>
      Effect.sync(() => {
        searches.push(input);
        return { matches: [], indexUpdatedAt: feed.generatedAt };
      }),
    listLocalRepos: () => Effect.succeed({ defaultCloneRoot: "~/Documents", repos: [] }),
  });
  const app = Layer.mergeAll(FleetAuthHttp.layer, FleetFeedHttp.layer, authProbeRoutes).pipe(
    Layer.provide(profile),
    Layer.provide(fleet),
    Layer.provide(
      Layer.mock(UsageGathering.UsageGathering)({
        local: () =>
          Effect.succeed({
            environmentId: peer,
            label: "Peer",
            readAt: feed.generatedAt,
            providers: [],
            sources: [],
          }),
      }),
    ),
    Layer.provideMerge(
      Layer.mock(ServerEnvironment.ServerEnvironment)({ getEnvironmentId: Effect.succeed(peer) }),
    ),
    Layer.provideMerge(
      ServerSettings.ServerSettingsService.layerTest({
        linkedEnvironmentsEnabled: options.linkedEnvironmentsEnabled ?? true,
      }),
    ),
    Layer.provideMerge(layerEnvironmentAuth),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
  );
  return { ...HttpRouter.toWebHandler(app, { disableLogger: true }), searches };
}

type Handler = (request: Request) => Promise<Response>;

const exchange = (handler: Handler, body: unknown) =>
  handler(
    new Request(`https://peer.example${VELO_FLEET_AUTH_EXCHANGE_ROUTE}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
const read = (
  handler: Handler,
  route: string,
  token?: string,
  headers: Record<string, string> = {},
) =>
  handler(
    new Request(`https://peer.example${route}`, {
      headers: { ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    }),
  );
const readOnlyRoutes = [
  VELO_FLEET_FEED_ROUTE,
  VELO_FLEET_USAGE_ROUTE,
  `${VELO_FLEET_SEARCH_ROUTE}?query=deploy&limit=5&includeArchived=false`,
  VELO_FLEET_REPOS_ROUTE,
];
const mintFeedToken = async (handler: Handler) => {
  const issued = await exchange(handler, { githubAccessToken: "owner-token", purpose: "feed" });
  expect(issued.status).toBe(200);
  const body = (await issued.json()) as { environmentId: string; pairingCode: string };
  expect(body.environmentId).toBe(peer);
  expect(body.pairingCode).toMatch(/^mtalk-feed-/);
  return body.pairingCode;
};

describe("read-only fleet feed credential", () => {
  it("is issued only to the GitHub owner and admits the read-only fleet routes", async () => {
    const { handler, dispose, searches } = makeApp();
    try {
      const refused = await exchange(handler, { githubAccessToken: "other", purpose: "feed" });
      expect(refused.status).toBe(403);
      const token = await mintFeedToken(handler);

      for (const route of readOnlyRoutes) {
        const ok = await read(handler, route, token);
        expect(ok.status, route).toBe(200);
        expect((await read(handler, route)).status, route).toBe(401);
        expect((await read(handler, route, `${token}x`)).status, route).toBe(401);
        const legacyRoute = route.replace("/api/velo/", "/api/mtalk/");
        expect((await read(handler, legacyRoute, token)).status, legacyRoute).toBe(200);
        expect((await read(handler, legacyRoute)).status, legacyRoute).toBe(401);
      }
      const legacyExchange = await handler(
        new Request("https://peer.example/api/mtalk/fleet-auth/exchange", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ githubAccessToken: "owner-token", purpose: "feed" }),
        }),
      );
      expect(legacyExchange.status).toBe(200);
      expect(searches).toEqual([
        { query: "deploy", limit: 5, includeArchived: false },
        { query: "deploy", limit: 5, includeArchived: false },
      ]);
      expect(await (await read(handler, VELO_FLEET_FEED_ROUTE, token)).json()).toMatchObject({
        environmentId: peer,
        label: "Peer",
      });
      expect((await read(handler, VELO_FLEET_SEARCH_ROUTE, token)).status).toBe(400);
    } finally {
      await dispose();
    }
  });

  it("is refused by HTTP API, WebSocket, MCP and pairing exchange on the same server", async () => {
    const { handler, dispose } = makeApp();
    try {
      const token = await mintFeedToken(handler);
      const probe = await read(handler, "/test/auth-probe", token);
      expect(await probe.json()).toEqual({
        http: "ServerAuthInvalidCredentialError",
        websocket: "ServerAuthInvalidCredentialError",
        mcp: "ServerAuthInvalidCredentialError",
        pairing: "ServerAuthInvalidCredentialError",
      });
    } finally {
      await dispose();
    }
  });

  it("refuses browser origins on every read-only fleet route", async () => {
    const { handler, dispose } = makeApp();
    try {
      const token = await mintFeedToken(handler);
      for (const route of readOnlyRoutes) {
        const refused = await read(handler, route, token, { origin: "https://evil.example" });
        expect(refused.status, route).toBe(403);
        expect(await refused.json()).toEqual({ error: "origin_not_allowed" });
      }
    } finally {
      await dispose();
    }
  });

  it("admits a peer link only while Linked environments is on, and feed tokens either way", async () => {
    for (const linkedEnvironmentsEnabled of [true, false]) {
      const { handler, dispose } = makeApp({ linkedEnvironmentsEnabled });
      try {
        const link = (await (
          await handler(
            new Request("https://peer.example/test/peer-link-session", { method: "POST" }),
          )
        ).json()) as { token: string };
        const feedToken = await mintFeedToken(handler);
        for (const route of readOnlyRoutes) {
          const viaLink = await read(handler, route, link.token);
          expect(viaLink.status, route).toBe(
            route === VELO_FLEET_USAGE_ROUTE ? 401 : linkedEnvironmentsEnabled ? 200 : 403,
          );
          if (!linkedEnvironmentsEnabled && route !== VELO_FLEET_USAGE_ROUTE) {
            expect(await viaLink.json()).toEqual({ error: "linked_environments_off" });
          }
          expect((await read(handler, route, feedToken)).status, route).toBe(200);
        }
      } finally {
        await dispose();
      }
    }
  });

  it("names the field it could not read in a bad exchange request", async () => {
    const { handler, dispose } = makeApp();
    try {
      const missing = await exchange(handler, { purpose: "feed" });
      expect(missing.status).toBe(400);
      expect(await missing.json()).toEqual({
        error: "invalid_request",
        message: "Missing or invalid githubAccessToken.",
      });
      const badPurpose = await exchange(handler, {
        githubAccessToken: "owner-token",
        purpose: "everything",
      });
      expect(badPurpose.status).toBe(400);
      expect(await badPurpose.json()).toEqual({
        error: "invalid_request",
        message: "Invalid fleet auth request.",
      });
    } finally {
      await dispose();
    }
  });

  it("refuses peer-link and client exchanges when the auth fence breaks before or during minting", async () => {
    for (const purpose of ["peer-link", "client"] as const) {
      let calls = 0;
      const before = makeApp({ fenceHolds: () => false });
      try {
        const refused = await exchange(before.handler, {
          githubAccessToken: "owner-token",
          purpose,
        });
        expect(refused.status, `${purpose} pre-mint`).toBe(403);
        expect(await refused.json()).toMatchObject({ error: "owner_changed" });
      } finally {
        await before.dispose();
      }

      // First fence check passes before minting; second fails right after minting, so the
      // code must be revoked and 403 returned.
      const during = makeApp({
        fenceHolds: () => {
          calls += 1;
          return calls === 1;
        },
      });
      try {
        const refused = await exchange(during.handler, {
          githubAccessToken: "owner-token",
          purpose,
        });
        expect(refused.status, `${purpose} post-mint`).toBe(403);
        expect(await refused.json()).toMatchObject({ error: "owner_changed" });
        const remaining = (await (await read(during.handler, "/test/pairing-links")).json()) as {
          count: number;
        };
        expect(remaining.count, `${purpose} revoked leaked link`).toBe(0);
      } finally {
        await during.dispose();
      }
    }
  });

  it("returns 403 for every exchange purpose when verifyOwnerToken rejects a foreign app token", async () => {
    const app = makeApp({
      verifyOwnerToken: () =>
        Effect.succeed({
          ok: false as const,
          status: 403 as const,
          code: "github_app_mismatch" as const,
          message:
            "This token was issued by a different GitHub app. Sign in again with the fleet's GitHub app.",
        }),
    });
    try {
      for (const purpose of ["client", "peer-link", "feed"] as const) {
        const refused = await exchange(app.handler, {
          githubAccessToken: "gh-cli-token",
          purpose,
        });
        expect(refused.status, purpose).toBe(403);
        expect(await refused.json()).toMatchObject({
          error: "github_app_mismatch",
          message: expect.stringContaining("Sign in again with the fleet's GitHub app"),
        });
      }
    } finally {
      await app.dispose();
    }
  });
});
