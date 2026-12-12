import {
  type AuthMcpClientAccess,
  type EnvironmentId,
  type MtalkFleetAutoLinkStatus,
  type MtalkPublishedEnvironment,
} from "@t3tools/contracts";
import { carriesLinkCredentials } from "@t3tools/shared/hostClassification";
import {
  isRedirectResponse,
  probeEnvironmentIdentity,
  sortPublishedEndpoints,
} from "@t3tools/shared/mtalk/githubApp";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as FleetProfileService from "./FleetProfileService.ts";

const PROBE_TIMEOUT_MS = 10_000;
const RECONCILE_CONCURRENCY = 4;

type AuthProbeOutcome =
  | { readonly kind: "alive"; readonly linkExpiresAt: DateTime.Utc | null }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "disabled" }
  | { readonly kind: "unreachable" };

export interface FleetAutoLinkReconcilerShape {
  readonly reconcileNow: () => Effect.Effect<ReadonlyArray<MtalkFleetAutoLinkStatus>>;
}

export class FleetAutoLinkReconciler extends Context.Service<
  FleetAutoLinkReconciler,
  FleetAutoLinkReconcilerShape
>()("t3/mtalk/remote/FleetAutoLinkReconciler") {}

/**
 * Makes one authenticated probe call to the peer's `/mcp` endpoint without creating a stateful
 * MCP session. A revoked session returns 401; a peer with links off returns 403; any other
 * non-5xx answer means the session authenticated.
 */
function probePeerLinkAuth(
  baseUrl: string,
  token: string,
  fetchImpl: typeof fetch,
): Effect.Effect<AuthProbeOutcome> {
  return Effect.tryPromise({
    try: async (signal): Promise<AuthProbeOutcome> => {
      const response = await fetchImpl(new URL("/mcp", baseUrl).toString(), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
        },
        body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
        redirect: "manual",
        signal,
      });
      if (isRedirectResponse(response)) return { kind: "unreachable" };
      if (response.status === 401) return { kind: "unauthorized" };
      if (response.status === 403) return { kind: "disabled" };
      if (response.status >= 500) return { kind: "unreachable" };
      const rawExpiry = response.headers.get(McpInvocationContext.LINK_EXPIRES_AT_HEADER);
      const parsedExpiry = rawExpiry ? DateTime.make(rawExpiry) : Option.none();
      return {
        kind: "alive",
        linkExpiresAt: Option.isSome(parsedExpiry) ? DateTime.toUtc(parsedExpiry.value) : null,
      };
    },
    catch: () => ({ kind: "unreachable" }) as const,
  }).pipe(
    Effect.timeoutOption(Duration.millis(PROBE_TIMEOUT_MS)),
    Effect.map(Option.getOrElse((): AuthProbeOutcome => ({ kind: "unreachable" }))),
    Effect.orElseSucceed((): AuthProbeOutcome => ({ kind: "unreachable" })),
  );
}

export interface FleetAutoLinkReconcilerOptions {
  readonly fetchFn?: typeof fetch;
  /** Disable background fibers in unit tests that drive `reconcileNow()` directly. */
  readonly background?: boolean;
}

const make = Effect.fn("FleetAutoLinkReconciler.make")(function* (
  options: FleetAutoLinkReconcilerOptions = {},
) {
  const profile = yield* FleetProfileService.FleetProfileService;
  const peerLinks = yield* PeerLinks.PeerLinks;
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const fetchImpl = options.fetchFn ?? globalThis.fetch;

  const lock = yield* Semaphore.make(1);
  // Remembers fenced access levels across a transient failure between unlink and link so a
  // hand-made fenced link to a fleet Mac is never escalated to full access (row 1.5).
  const rememberedFencedAccess = new Map<EnvironmentId, AuthMcpClientAccess>();

  const reconcilePeer = Effect.fn("FleetAutoLinkReconciler.reconcilePeer")(function* (
    env: MtalkPublishedEnvironment,
    isCurrent: (() => boolean) | undefined,
  ): Effect.fn.Return<MtalkFleetAutoLinkStatus> {
    const ordered = sortPublishedEndpoints(env.endpoints).map((endpoint) => endpoint.url);
    const safeUrls = ordered.filter(carriesLinkCredentials);
    if (safeUrls.length === 0) {
      return {
        environmentId: env.environmentId,
        state: "skipped",
        reason:
          env.endpoints.length === 0
            ? "No endpoints published."
            : "Reachable only over plain-http LAN. Connect over Tailscale or a Cloudflare Tunnel to link.",
      };
    }

    const existing = yield* peerLinks
      .get(env.environmentId)
      .pipe(Effect.catchCause(() => Effect.succeedNone));
    const desiredAccess: AuthMcpClientAccess = Option.isSome(existing)
      ? existing.value.access
      : (rememberedFencedAccess.get(env.environmentId) ?? "full-access");
    const now = yield* DateTime.now;

    let needsRelink = false;
    if (Option.isNone(existing)) {
      needsRelink = true;
    } else if (DateTime.isLessThanOrEqualTo(existing.value.expiresAt, now)) {
      // Row 1.3: expired link is treated as missing and relinked at its existing access level.
      needsRelink = true;
    } else {
      const resolved = yield* peerLinks.resolve(env.environmentId).pipe(Effect.result);
      if (Result.isSuccess(resolved)) {
        const probe = yield* probePeerLinkAuth(
          resolved.success.url,
          resolved.success.token,
          fetchImpl,
        );
        if (probe.kind === "alive") {
          if (probe.linkExpiresAt !== null) {
            yield* peerLinks.recordExpiry(env.environmentId, probe.linkExpiresAt);
          }
          rememberedFencedAccess.delete(env.environmentId);
          return { environmentId: env.environmentId, state: "linked", reason: null };
        }
        if (probe.kind === "disabled") {
          return {
            environmentId: env.environmentId,
            state: "skipped",
            reason: "Linked environments is off on this Mac.",
          };
        }
        if (probe.kind === "unreachable") {
          return { environmentId: env.environmentId, state: "skipped", reason: null };
        }
        // Row 1.2: 401 means the session was revoked or lost on the receiver -> unlink & relink.
        needsRelink = true;
      } else {
        const failure = resolved.failure;
        if (failure.reason === "expired" || failure.reason === "unknown_link") {
          needsRelink = true;
        } else if (failure.reason === "incompatible") {
          return {
            environmentId: env.environmentId,
            state: "error",
            reason: failure.message,
          };
        } else if (failure.reason === "disabled") {
          return {
            environmentId: env.environmentId,
            state: "skipped",
            reason: failure.message,
          };
        } else {
          // Existing URLs did not answer; check whether a newer published URL answers as this Mac.
          const newUrls = safeUrls.filter((url) => !existing.value.urls.includes(url));
          let movedOnline = false;
          for (const candidateUrl of newUrls) {
            const answeredAs = yield* Effect.tryPromise({
              try: () => probeEnvironmentIdentity(candidateUrl, fetchImpl, PROBE_TIMEOUT_MS),
              catch: () => null,
            }).pipe(Effect.orElseSucceed(() => null));
            if (answeredAs === env.environmentId) {
              movedOnline = true;
              break;
            }
          }
          if (!movedOnline) {
            // Row 1.6: Mac is asleep or offline -> skip and retry next sync.
            return { environmentId: env.environmentId, state: "skipped", reason: null };
          }
          needsRelink = true;
        }
      }
    }

    if (!needsRelink) {
      return { environmentId: env.environmentId, state: "linked", reason: null };
    }

    let lastError: string | null = null;
    for (const url of safeUrls) {
      const minted = yield* profile
        .mintRemotePairing({
          targetBaseUrl: url,
          expectedEnvironmentId: env.environmentId,
          purpose: "peer-link",
          ...(desiredAccess !== "full-access" ? { access: desiredAccess } : {}),
        })
        .pipe(Effect.result);
      if (Result.isFailure(minted)) {
        lastError = minted.failure.message;
        continue;
      }

      if (desiredAccess !== "full-access") {
        rememberedFencedAccess.set(env.environmentId, desiredAccess);
      }
      // Row 1.4: unlink first so the old session at the peer is revoked before creating a new one.
      if (Option.isSome(existing)) {
        yield* peerLinks
          .unlink(env.environmentId, { linkedAt: existing.value.linkedAt })
          .pipe(Effect.ignoreCause({ log: false }));
      }
      const alternateUrls = safeUrls.filter((candidate) => candidate !== url);
      const linked = yield* peerLinks
        .link(
          {
            url,
            ...(alternateUrls.length > 0 ? { alternateUrls } : {}),
            pairingCode: minted.success.pairingCode,
            access: desiredAccess,
            expectedEnvironmentId: env.environmentId,
            expectedLabel: env.label,
          },
          isCurrent,
        )
        .pipe(Effect.result);
      if (Result.isSuccess(linked)) {
        rememberedFencedAccess.delete(env.environmentId);
        return { environmentId: env.environmentId, state: "linked", reason: null };
      }
      lastError = linked.failure.message;
      if (linked.failure.reason === "incompatible" || linked.failure.reason === "disabled") {
        return {
          environmentId: env.environmentId,
          state: "error",
          reason: linked.failure.message,
        };
      }
    }

    return { environmentId: env.environmentId, state: "skipped", reason: lastError };
  });

  const reconcileNow: FleetAutoLinkReconcilerShape["reconcileNow"] = Effect.fn(
    "FleetAutoLinkReconciler.reconcileNow",
  )(function* () {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const view = yield* profile.searchHostView;
        if (view.departed || !view.fleetKnown) {
          yield* profile.reportAutoLinkStatuses([]);
          return [];
        }
        const enabled = yield* peerLinks.enabled.pipe(Effect.orElseSucceed(() => false));
        if (!enabled) {
          yield* profile.reportAutoLinkStatuses([]);
          return [];
        }
        const peers = view.environments.filter(
          (entry) => entry.environmentId !== view.localEnvironmentId,
        );
        const results = yield* Effect.forEach(
          peers,
          (peer) => reconcilePeer(peer, view.isCurrent),
          {
            concurrency: RECONCILE_CONCURRENCY,
          },
        );
        yield* profile.reportAutoLinkStatuses(results);
        return results;
      }),
    );
  });

  if (options.background !== false) {
    // Reconcile on server start, on fleet list updates, and on every periodic sync (~5 min).
    yield* Effect.forkScoped(reconcileNow().pipe(Effect.ignoreCause({ log: true })));
    yield* Effect.forkScoped(
      profile.fleetChanges.pipe(
        Stream.runForEach(() => reconcileNow().pipe(Effect.ignoreCause({ log: true }))),
      ),
    );
    if (Option.isSome(serverSettings)) {
      yield* Effect.forkScoped(
        serverSettings.value.streamChanges.pipe(
          Stream.map((settings) => settings.linkedEnvironmentsEnabled),
          Stream.changes,
          Stream.filter(Boolean),
          Stream.runForEach(() => reconcileNow().pipe(Effect.ignoreCause({ log: true }))),
        ),
      );
    }
  }

  return FleetAutoLinkReconciler.of({ reconcileNow });
});

export const layer = Layer.effect(FleetAutoLinkReconciler, make());
export const makeLayer = (options?: FleetAutoLinkReconcilerOptions) =>
  Layer.effect(FleetAutoLinkReconciler, make(options));
