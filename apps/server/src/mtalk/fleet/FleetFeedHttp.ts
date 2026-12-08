import { FleetFeedCursor, FleetFeedPayload, MTALK_FLEET_FEED_ROUTE } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as FleetProfileService from "../remote/FleetProfileService.ts";
import * as FleetService from "./FleetService.ts";

const NO_STORE = { "cache-control": "no-store" };

const encodeFeed = Schema.encodeEffect(Schema.toCodecJson(FleetFeedPayload));

const decodeCursor = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.NullOr(FleetFeedCursor)),
);

const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

/**
 * Fork-only, side-effect-free `GET /api/mtalk/fleet/feed`. Admits a read-only feed token from the
 * GitHub-verified exchange, or a peer link (same bearer auth as `linkThreadHttp.ts`).
 */
const makeFeedRoute = (
  fleet: FleetService.FleetServiceShape,
  profile: Option.Option<FleetProfileService.FleetProfileServiceShape>,
) =>
  HttpRouter.add(
    "GET",
    MTALK_FLEET_FEED_ROUTE,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (request.headers.origin !== undefined) return refusal(403, "origin_not_allowed");

      const bearer = request.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
      const feedToken =
        bearer !== undefined && Option.isSome(profile)
          ? yield* profile.value.verifyFeedToken(bearer)
          : false;
      let linkExpiresAt: DateTime.Utc | undefined;
      if (!feedToken) {
        // Older Macs mirror through a hand-made peer link; keep answering them.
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
        linkExpiresAt = client.value.linkExpiresAt;
      }

      const params = new URLSearchParams(request.url.split("?", 2)[1] ?? "");
      const since = params.get("since");
      const rawLimit = params.get("limit");
      const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
      const limit =
        parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
          ? Math.min(parsedLimit, 2000)
          : 500;

      const cursors: {
        threadCursor?: FleetFeedCursor | null;
        itemCursor?: FleetFeedCursor | null;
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
      return linkExpiresAt === undefined
        ? response
        : HttpServerResponse.setHeader(
            response,
            McpInvocationContext.LINK_EXPIRES_AT_HEADER,
            DateTime.formatIso(linkExpiresAt),
          );
    }),
  );

export const layer = Layer.unwrap(
  Effect.all([
    FleetService.FleetService,
    Effect.serviceOption(FleetProfileService.FleetProfileService),
  ]).pipe(Effect.map(([fleet, profile]) => makeFeedRoute(fleet, profile))),
);
