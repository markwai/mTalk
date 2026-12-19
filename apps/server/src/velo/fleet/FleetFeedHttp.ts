import {
  EnvironmentId,
  FleetFeedCursor,
  FleetFeedPayload,
  FleetListReposResult,
  FleetSearchResult,
  FleetSettingsPokePayload,
  VELO_FLEET_FEED_ROUTE,
  VELO_FLEET_SETTINGS_POKE_ROUTE,
  VELO_FLEET_USAGE_ROUTE,
  FleetUsageReading,
  VELO_FLEET_REPOS_ROUTE,
  VELO_FLEET_SEARCH_ROUTE,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { legacyApiRoute } from "@t3tools/shared/legacyIdentity";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as FleetSettingsService from "../fleetSettings/FleetSettingsService.ts";
import * as FleetProfileService from "../remote/FleetProfileService.ts";
import * as UsageGathering from "../usage/UsageGathering.ts";
import * as FleetService from "./FleetService.ts";

const NO_STORE = { "cache-control": "no-store" };

const encodeUsage = Schema.encodeEffect(Schema.toCodecJson(FleetUsageReading));
const encodeFeed = Schema.encodeEffect(Schema.toCodecJson(FleetFeedPayload));
const encodeSearch = Schema.encodeEffect(Schema.toCodecJson(FleetSearchResult));
const encodeRepos = Schema.encodeEffect(Schema.toCodecJson(FleetListReposResult));

const decodeCursor = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.NullOr(FleetFeedCursor)),
);

const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

/**
 * Admits a read-only fleet reader: a feed token from the GitHub-verified exchange, or a peer link
 * (same bearer auth as `linkThreadHttp.ts`). Returns the response to send when refused.
 */
const admitFleetReader = Effect.fn("FleetFeedHttp.admitFleetReader")(function* (
  profile: Option.Option<FleetProfileService.FleetProfileServiceShape>,
  feedOnly = false,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined) {
    return { refused: refusal(403, "origin_not_allowed") } as const;
  }
  const bearer = request.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
  const feedToken =
    bearer !== undefined && Option.isSome(profile)
      ? yield* profile.value.verifyFeedToken(bearer)
      : false;
  if (feedToken) return { linkExpiresAt: undefined } as const;
  if (feedOnly) return { refused: refusal(401, "unauthorized") } as const;
  // Older Macs mirror through a hand-made peer link; keep answering them.
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const settings = yield* ServerSettings.ServerSettingsService;
  const linksEnabled = yield* settings.getSettings.pipe(
    Effect.map((current) => current.linkedEnvironmentsEnabled),
    Effect.orElseSucceed(() => false),
  );
  const client = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
  if (client._tag === "None") return { refused: refusal(401, "unauthorized") } as const;
  if (!client.value.peerLink) return { refused: refusal(403, "not_a_link_session") } as const;
  if (!linksEnabled) return { refused: refusal(403, "linked_environments_off") } as const;
  return { linkExpiresAt: client.value.linkExpiresAt } as const;
});

const respond = (body: unknown, linkExpiresAt: DateTime.Utc | undefined) => {
  const response = HttpServerResponse.jsonUnsafe(body, { headers: NO_STORE });
  return linkExpiresAt === undefined
    ? response
    : HttpServerResponse.setHeader(
        response,
        McpInvocationContext.LINK_EXPIRES_AT_HEADER,
        DateTime.formatIso(linkExpiresAt),
      );
};

const searchParams = Effect.map(
  HttpServerRequest.HttpServerRequest,
  (request) => new URLSearchParams(request.url.split("?", 2)[1] ?? ""),
);

const positiveInt = (raw: string | null) => {
  const parsed = raw ? Number.parseInt(raw, 10) : undefined;
  return parsed !== undefined && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};

/** Fork-only, side-effect-free `GET /api/velo/fleet/feed`. */
const makeFeedRoute = (
  fleet: FleetService.FleetServiceShape,
  profile: Option.Option<FleetProfileService.FleetProfileServiceShape>,
) => {
  const handler = Effect.gen(function* () {
    const admitted = yield* admitFleetReader(profile);
    if ("refused" in admitted) return admitted.refused;

    const params = yield* searchParams;
    const since = params.get("since");
    const limit = Math.min(positiveInt(params.get("limit")) ?? 500, 2000);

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
    return respond(payload.value, admitted.linkExpiresAt);
  });
  return Layer.mergeAll(
    HttpRouter.add("GET", VELO_FLEET_FEED_ROUTE, handler),
    HttpRouter.add("GET", legacyApiRoute(VELO_FLEET_FEED_ROUTE), handler),
  );
};

/**
 * Fork-only, read-only `GET /api/velo/fleet/search`: searches this Mac's own index only, so a
 * Mac asked by another never forwards the question on.
 */
const makeSearchRoute = (
  fleet: FleetService.FleetServiceShape,
  profile: Option.Option<FleetProfileService.FleetProfileServiceShape>,
) => {
  const handler = Effect.gen(function* () {
    const admitted = yield* admitFleetReader(profile);
    if ("refused" in admitted) return admitted.refused;
    const params = yield* searchParams;
    const query = params.get("query")?.trim();
    if (!query) return refusal(400, "invalid_search_query");
    const limit = positiveInt(params.get("limit"));
    const environmentId = params.get("environmentId");
    const flag = (key: string) => {
      const raw = params.get(key);
      return raw === null ? undefined : raw === "true";
    };
    const includeArchived = flag("includeArchived");
    const includeLocal = flag("includeLocal");
    const payload = yield* fleet
      .searchLocalIndex({
        query,
        ...(limit !== undefined ? { limit } : {}),
        ...(environmentId ? { environmentId: EnvironmentId.make(environmentId) } : {}),
        ...(includeArchived !== undefined ? { includeArchived } : {}),
        ...(includeLocal !== undefined ? { includeLocal } : {}),
      })
      .pipe(Effect.flatMap(encodeSearch), Effect.option);
    if (payload._tag === "None") return refusal(500, "fleet_search_failed");
    return respond(payload.value, admitted.linkExpiresAt);
  });
  return Layer.mergeAll(
    HttpRouter.add("GET", VELO_FLEET_SEARCH_ROUTE, handler),
    HttpRouter.add("GET", legacyApiRoute(VELO_FLEET_SEARCH_ROUTE), handler),
  );
};

/** Fork-only, read-only `GET /api/velo/fleet/repos` from this Mac's own catalog. */
const makeReposRoute = (
  fleet: FleetService.FleetServiceShape,
  profile: Option.Option<FleetProfileService.FleetProfileServiceShape>,
) => {
  const handler = Effect.gen(function* () {
    const admitted = yield* admitFleetReader(profile);
    if ("refused" in admitted) return admitted.refused;
    const payload = yield* fleet.listLocalRepos().pipe(Effect.flatMap(encodeRepos), Effect.option);
    if (payload._tag === "None") return refusal(500, "fleet_repos_failed");
    return respond(payload.value, admitted.linkExpiresAt);
  });
  return Layer.mergeAll(
    HttpRouter.add("GET", VELO_FLEET_REPOS_ROUTE, handler),
    HttpRouter.add("GET", legacyApiRoute(VELO_FLEET_REPOS_ROUTE), handler),
  );
};

const decodePoke = Schema.decodeUnknownEffect(FleetSettingsPokePayload);

/** Fork-only peer poke route telling this Mac to pull fresh `fleet-settings.json`. */
const makeSettingsPokeRoute = (
  fleetSettings: FleetSettingsService.FleetSettingsServiceShape,
  profile: Option.Option<FleetProfileService.FleetProfileServiceShape>,
) => {
  const handler = Effect.gen(function* () {
    const admitted = yield* admitFleetReader(profile, true);
    if ("refused" in admitted) return admitted.refused;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
    const parsed = yield* decodePoke(rawBody).pipe(Effect.orElseSucceed(() => ({})));
    yield* fleetSettings.handlePoke(parsed);
    return respond({ ok: true }, admitted.linkExpiresAt);
  });
  return Layer.mergeAll(
    HttpRouter.add("POST", VELO_FLEET_SETTINGS_POKE_ROUTE, handler),
    HttpRouter.add("POST", legacyApiRoute(VELO_FLEET_SETTINGS_POKE_ROUTE), handler),
  );
};

const makeUsageRoute = (
  usage: UsageGathering.UsageGathering["Service"],
  profile: Option.Option<FleetProfileService.FleetProfileServiceShape>,
) => {
  const handler = Effect.gen(function* () {
    const admitted = yield* admitFleetReader(profile, true);
    if ("refused" in admitted) return admitted.refused;
    const params = yield* searchParams;
    const reading = yield* usage.local(positiveInt(params.get("maxAge")) ?? 300000);
    const payload = yield* encodeUsage(reading);
    return respond(payload, admitted.linkExpiresAt);
  });
  return Layer.mergeAll(
    HttpRouter.add("GET", VELO_FLEET_USAGE_ROUTE, handler),
    HttpRouter.add("GET", legacyApiRoute(VELO_FLEET_USAGE_ROUTE), handler),
  );
};

export const layer = Layer.unwrap(
  Effect.all([
    FleetService.FleetService,
    Effect.serviceOption(UsageGathering.UsageGathering),
    Effect.serviceOption(FleetProfileService.FleetProfileService),
    Effect.serviceOption(FleetSettingsService.FleetSettingsService),
  ]).pipe(
    Effect.map(([fleet, usage, profile, fleetSettings]) =>
      Layer.mergeAll(
        Option.isNone(usage) ? Layer.empty : makeUsageRoute(usage.value, profile),
        Option.isNone(fleetSettings)
          ? Layer.empty
          : makeSettingsPokeRoute(fleetSettings.value, profile),
        makeFeedRoute(fleet, profile),
        makeSearchRoute(fleet, profile),
        makeReposRoute(fleet, profile),
      ),
    ),
  ),
);
