import {
  AuthStandardClientScopes,
  VELO_FLEET_AUTH_EXCHANGE_ROUTE,
  VeloFleetAuthExchangeRequest,
  VeloFleetAuthExchangeResponse,
} from "@t3tools/contracts";
import { legacyApiRoute } from "@t3tools/shared/legacyIdentity";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as FleetProfileService from "./FleetProfileService.ts";

const NO_STORE = {
  "cache-control": "no-store",
  pragma: "no-cache",
} as const;

const decodeRequest = Schema.decodeUnknownEffect(VeloFleetAuthExchangeRequest);
const encodeResponse = Schema.encodeEffect(Schema.toCodecJson(VeloFleetAuthExchangeResponse));

const jsonError = (status: number, error: string, message: string) =>
  HttpServerResponse.jsonUnsafe({ error, message }, { status, headers: NO_STORE });

/**
 * Fork-only `POST /api/velo/fleet-auth/exchange`: once the caller's GitHub token matches this
 * server's owner, mints a one-time pairing code (exchanged via `/oauth/token`), or for purpose
 * `feed` a read-only token that only the fleet feed route accepts.
 */
const makeAuthExchangeRoute = (profile: FleetProfileService.FleetProfileServiceShape) => {
  const handler = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rawBody = yield* request.json.pipe(Effect.option);
    if (rawBody._tag === "None") {
      return jsonError(400, "invalid_json", "Expected a JSON request body.");
    }
    const parsed = yield* decodeRequest(rawBody.value).pipe(Effect.option);
    if (parsed._tag === "None") {
      const token = Predicate.hasProperty(rawBody.value, "githubAccessToken")
        ? rawBody.value.githubAccessToken
        : undefined;
      return jsonError(
        400,
        "invalid_request",
        typeof token === "string" && token.trim().length > 0
          ? "Invalid fleet auth request."
          : "Missing or invalid githubAccessToken.",
      );
    }

    const verified = yield* profile.verifyOwnerToken(parsed.value.githubAccessToken);
    if (!verified.ok) {
      return jsonError(verified.status, verified.code, verified.message);
    }

    const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    const environmentId = yield* serverEnvironment.getEnvironmentId;

    if (parsed.value.purpose === "feed") {
      const feed = yield* profile.issueFeedToken(verified.fence).pipe(Effect.option);
      if (feed._tag === "None") {
        return jsonError(403, "owner_changed", FleetProfileService.OWNER_AUTH_CHANGED_MESSAGE);
      }
      const feedPayload = yield* encodeResponse({
        environmentId,
        label: `Velo Fleet Feed (${verified.ownerLogin})`,
        pairingCode: feed.value.token,
        expiresAt: feed.value.expiresAt,
      }).pipe(Effect.option);
      if (feedPayload._tag === "None") {
        return jsonError(500, "encode_failed", "Failed to encode feed credential.");
      }
      return HttpServerResponse.jsonUnsafe(feedPayload.value, { status: 200, headers: NO_STORE });
    }

    if (!(yield* profile.checkAuthFence(verified.fence))) {
      return jsonError(403, "owner_changed", FleetProfileService.OWNER_AUTH_CHANGED_MESSAGE);
    }

    const issued =
      parsed.value.purpose === "peer-link"
        ? yield* environmentAuth
            .issuePairingCredential({
              purpose: "peer-link",
              access: parsed.value.access ?? "full-access",
              label: parsed.value.clientLabel ?? `Velo Fleet Peer (${verified.ownerLogin})`,
            })
            .pipe(Effect.option)
        : yield* environmentAuth
            .createPairingLink({
              scopes: AuthStandardClientScopes,
              ttl: Duration.minutes(2),
              label: parsed.value.clientLabel ?? `Velo Fleet (${verified.ownerLogin})`,
            })
            .pipe(Effect.option);

    if (issued._tag === "None") {
      return jsonError(500, "pairing_mint_failed", "Failed to mint pairing credential.");
    }

    if (!(yield* profile.checkAuthFence(verified.fence))) {
      yield* environmentAuth.revokePairingLink(issued.value.id).pipe(Effect.ignore);
      return jsonError(403, "owner_changed", FleetProfileService.OWNER_AUTH_CHANGED_MESSAGE);
    }

    const payload = yield* encodeResponse({
      environmentId,
      label: issued.value.label ?? "Velo",
      pairingCode: issued.value.credential,
      expiresAt:
        typeof issued.value.expiresAt === "string"
          ? issued.value.expiresAt
          : DateTime.formatIso(issued.value.expiresAt),
    }).pipe(Effect.option);

    if (payload._tag === "None") {
      return jsonError(500, "encode_failed", "Failed to encode pairing response.");
    }

    return HttpServerResponse.jsonUnsafe(payload.value, { status: 200, headers: NO_STORE });
  });
  return Layer.mergeAll(
    HttpRouter.add("POST", VELO_FLEET_AUTH_EXCHANGE_ROUTE, handler),
    HttpRouter.add("POST", legacyApiRoute(VELO_FLEET_AUTH_EXCHANGE_ROUTE), handler),
  );
};

export const layer = Layer.unwrap(
  Effect.map(FleetProfileService.FleetProfileService, makeAuthExchangeRoute),
);
