import { FleetFeedCursor, FleetFeedPayload, MTALK_FLEET_FEED_ROUTE } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as FleetService from "./FleetService.ts";

const NO_STORE = { "cache-control": "no-store" };

const encodeFeed = Schema.encodeEffect(Schema.toCodecJson(FleetFeedPayload));

const decodeCursor = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.NullOr(FleetFeedCursor)),
);

const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

/**
 * Fork-only read-only peer feed endpoint
 * (`GET /api/mtalk/fleet/feed?since=<iso>&threadCursor=<json>&itemCursor=<json>&limit=<n>`).
 * Admits linked peers using the exact same peer-link bearer auth as `linkThreadHttp.ts`.
 * Completely side-effect-free (never marks delegated results delivered).
 */
const makeFeedRoute = (fleet: FleetService.FleetServiceShape) =>
  HttpRouter.add(
    "GET",
    MTALK_FLEET_FEED_ROUTE,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (request.headers.origin !== undefined) return refusal(403, "origin_not_allowed");

      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const settings = yield* ServerSettings.ServerSettingsService;
      const linksEnabled = yield* settings.getSettings.pipe(
        Effect.map((current) => current.linkedEnvironmentsEnabled),
        Effect.orElseSucceed(() => false),
      );

      const client = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
      if (client._tag === "None") return refusal(401, "unauthorized");
      if (!client.value.peerLink) return refusal(403, "not_a_link_session");
      if (!linksEnabled) return refusal(403, "linked_environments_off");

      const params = new URLSearchParams(request.url.split("?", 2)[1] ?? "");
      const since = params.get("since");
      const rawLimit = params.get("limit");
      const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
      const limit =
        parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
          ? Math.min(parsedLimit, 2000)
          : 500;

      const cursors: {
        threadCursor?: typeof FleetFeedCursor.Type | null;
        itemCursor?: typeof FleetFeedCursor.Type | null;
      } = {};
      for (const key of ["threadCursor", "itemCursor"] as const) {
        const raw = params.get(key);
        if (raw === null) continue;
        const parsed = yield* decodeCursor(raw).pipe(Effect.option);
        if (parsed._tag === "None") return refusal(400, "invalid_feed_cursor");
        cursors[key] = parsed.value;
      }
      const payload = yield* fleet
        .getLocalFeed({ since, limit, ...cursors })
        .pipe(Effect.flatMap(encodeFeed), Effect.option);
      if (payload._tag === "None") return refusal(500, "fleet_feed_failed");

      const response = HttpServerResponse.jsonUnsafe(payload.value, { headers: NO_STORE });
      return client.value.linkExpiresAt === undefined
        ? response
        : HttpServerResponse.setHeader(
            response,
            McpInvocationContext.LINK_EXPIRES_AT_HEADER,
            DateTime.formatIso(client.value.linkExpiresAt),
          );
    }),
  );

export const layer = Layer.unwrap(Effect.map(FleetService.FleetService, makeFeedRoute));
