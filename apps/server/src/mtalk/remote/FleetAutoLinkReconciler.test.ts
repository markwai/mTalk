import {
  type AuthMcpClientAccess,
  EnvironmentId,
  type MtalkFleetAutoLinkStatus,
  type MtalkPublishedEnvironment,
  type PeerLink,
  PeerLinkError,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as FleetAutoLinkReconciler from "./FleetAutoLinkReconciler.ts";
import * as FleetProfileService from "./FleetProfileService.ts";

const selfId = EnvironmentId.make("env-a");
const peerB = EnvironmentId.make("env-b");
const peerC = EnvironmentId.make("env-c");
const peerLanOnly = EnvironmentId.make("env-lan");
const peerOffline = EnvironmentId.make("env-offline");

const makeEnv = (
  environmentId: EnvironmentId,
  label: string,
  endpoints: MtalkPublishedEnvironment["endpoints"],
): MtalkPublishedEnvironment => ({
  version: 1,
  environmentId,
  label,
  platform: "darwin",
  endpoints,
  updatedAt: "2026-12-08T00:00:00.000Z",
  autoLink: true,
});

interface HarnessOptions {
  readonly enabled?: boolean;
  readonly signedIn?: boolean;
  readonly removedFromFleet?: boolean;
  readonly environments: ReadonlyArray<MtalkPublishedEnvironment>;
  readonly initialLinks?: ReadonlyArray<{
    readonly link: PeerLink;
    readonly token: string;
  }>;
  readonly probeStatusByPeer?: Readonly<Record<string, number>>;
  readonly offlinePeers?: ReadonlySet<string>;
}

const runReconcile = Effect.fn("test.FleetAutoLinkReconciler.run")(function* (
  options: HarnessOptions,
) {
  const now = yield* DateTime.now;
  const stored = new Map<EnvironmentId, { link: PeerLink; token: string }>();
  for (const entry of options.initialLinks ?? []) {
    stored.set(entry.link.environmentId, { ...entry });
  }
  const events: string[] = [];
  const mintedRequests: Array<{
    readonly environmentId: EnvironmentId | undefined;
    readonly access: AuthMcpClientAccess | undefined;
    readonly url: string;
  }> = [];
  let reportedStatuses: ReadonlyArray<MtalkFleetAutoLinkStatus> = [];
  let nextTokenId = 0;

  const peerLinksLayer = Layer.succeed(
    PeerLinks.PeerLinks,
    PeerLinks.PeerLinks.of({
      denial: Effect.die("unused"),
      linkUnlessLinked: () => Effect.die("unused"),
      list: Effect.die("unused"),
      names: Effect.die("unused"),
      recordOutcome: () => Effect.die("unused"),
      enabled: Effect.succeed(options.enabled ?? true),
      get: (environmentId) =>
        Effect.succeed(Option.fromUndefinedOr(stored.get(environmentId)?.link)),
      resolve: (environmentId) => {
        const entry = stored.get(environmentId);
        if (!entry) {
          return Effect.fail(new PeerLinkError({ reason: "unknown_link", message: "Not linked." }));
        }
        if (DateTime.isLessThanOrEqualTo(entry.link.expiresAt, now)) {
          return Effect.fail(new PeerLinkError({ reason: "expired", message: "Expired." }));
        }
        if (options.offlinePeers?.has(environmentId)) {
          return Effect.fail(new PeerLinkError({ reason: "unreachable", message: "Offline." }));
        }
        return Effect.succeed({
          link: entry.link,
          url: entry.link.urls[0]!,
          token: entry.token,
          capabilities: {
            peerLinks: true,
            peerLinkLimits: true,
          } as never,
        });
      },
      unlink: (environmentId) =>
        Effect.sync(() => {
          events.push(`unlink:${environmentId}`);
          const removed = stored.delete(environmentId);
          return { removed, endedThere: removed };
        }),
      link: (input) =>
        Effect.sync(() => {
          const targetId = input.expectedEnvironmentId!;
          events.push(`link:${targetId}:${input.access}`);
          const nextLink: PeerLink = {
            environmentId: targetId,
            label: input.expectedLabel ?? targetId,
            urls: [input.url, ...(input.alternateUrls ?? [])],
            access: input.access,
            linkedAt: now,
            expiresAt: DateTime.add(now, { days: 30 }),
            lastReachedAt: now,
            lastError: null,
          };
          stored.set(targetId, { link: nextLink, token: `tok-${++nextTokenId}` });
          return nextLink;
        }),
      recordExpiry: () => Effect.void,
    }),
  );

  const profileLayer = Layer.succeed(
    FleetProfileService.FleetProfileService,
    FleetProfileService.FleetProfileService.of({
      usageHostState: Effect.die("unused"),
      usageHostChanges: Stream.die("unused"),
      hubRoutingState: Effect.die("unused"),
      hubRoutingChanges: Stream.die("unused"),
      codexAccounts: () => Effect.die("unused"),
      saveHubRoutingPolicy: () => Effect.die("unused"),
      setUsageHost: () => Effect.die("unused"),
      setSearchHost: () => Effect.die("unused"),
      mintFeedCredential: () => Effect.die("unused"),
      status: () => Effect.die("unused"),
      startDeviceAuth: () => Effect.die("unused"),
      pollDeviceAuth: () => Effect.die("unused"),
      configure: () => Effect.die("unused"),
      syncNow: () => Effect.die("unused"),
      signOut: () => Effect.die("unused"),
      removeEnvironment: () => Effect.die("unused"),
      rejoinFleet: () => Effect.die("unused"),
      verifyOwnerToken: () => Effect.die("unused"),
      checkAuthFence: () => Effect.die("unused"),
      issueFeedToken: () => Effect.die("unused"),
      verifyFeedToken: () => Effect.die("unused"),
      searchHostView: Effect.succeed({
        localEnvironmentId: selfId,
        environments: options.environments,
        fleetKnown: options.signedIn ?? true,
        departed: options.removedFromFleet ?? false,
        searchHost: null,
        searchHostKnown: false,
      }),
      fleetChanges: Stream.empty,
      reportAutoLinkStatuses: (statuses) =>
        Effect.sync(() => {
          reportedStatuses = statuses;
        }),
      mintRemotePairing: (input) => {
        mintedRequests.push({
          environmentId: input.expectedEnvironmentId,
          access: input.access,
          url: input.targetBaseUrl,
        });
        if (input.expectedEnvironmentId && options.offlinePeers?.has(input.expectedEnvironmentId)) {
          return Effect.fail({ _tag: "MtalkRemoteError", message: "Peer offline" } as never);
        }
        return Effect.succeed({
          environmentId: input.expectedEnvironmentId!,
          label: "Peer",
          pairingCode: `PAIR-${input.expectedEnvironmentId}-${input.access ?? "full-access"}`,
          expiresAt: "2026-12-08T01:00:00.000Z",
        });
      },
    }),
  );

  const probeCalls: Array<{ readonly url: string; readonly auth: string | null }> = [];
  const fetchFn: typeof fetch = async (request, init) => {
    const url = String(request);
    const headers = new Headers(init?.headers);
    probeCalls.push({ url, auth: headers.get("authorization") });
    for (const env of options.environments) {
      if (env.endpoints.some((ep) => url.startsWith(ep.url))) {
        if (options.offlinePeers?.has(env.environmentId)) {
          throw new Error("ECONNREFUSED");
        }
        const status = options.probeStatusByPeer?.[env.environmentId] ?? 200;
        return new Response("{}", { status });
      }
    }
    return new Response("{}", { status: 404 });
  };

  const layer = FleetAutoLinkReconciler.makeLayer({ fetchFn, background: false }).pipe(
    Layer.provide(Layer.mergeAll(peerLinksLayer, profileLayer)),
  );
  const ctx = yield* Layer.build(layer);
  const reconciler = Context.get(ctx, FleetAutoLinkReconciler.FleetAutoLinkReconciler);
  const results = yield* reconciler.reconcileNow();
  return { results, stored, events, mintedRequests, probeCalls, reportedStatuses };
});

describe("FleetAutoLinkReconciler", () => {
  it.effect(
    "links fleet Macs at full access, skips plain-http LAN and offline Macs (rows 1.1, 1.6, 1.8)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const res = yield* runReconcile({
            environments: [
              makeEnv(selfId, "Mac A", [{ kind: "cloudflare", url: "https://a.example.com" }]),
              makeEnv(peerB, "Mac B", [
                { kind: "lan", url: "http://192.168.1.20:4773" },
                { kind: "tailscale", url: "http://mac-b.tail123.ts.net:4773" },
                { kind: "cloudflare", url: "https://b.example.com" },
              ]),
              makeEnv(peerLanOnly, "LAN Mac", [{ kind: "lan", url: "http://192.168.1.50:4773" }]),
              makeEnv(peerOffline, "Offline Mac", [
                { kind: "cloudflare", url: "https://offline.example.com" },
              ]),
            ],
            offlinePeers: new Set([peerOffline]),
          });

          expect(res.stored.get(peerB)?.link.access).toBe("full-access");
          expect(res.stored.get(peerB)?.link.urls).toEqual([
            "http://mac-b.tail123.ts.net:4773",
            "https://b.example.com",
          ]);
          expect(res.stored.has(peerLanOnly)).toBe(false);
          expect(res.stored.has(peerOffline)).toBe(false);
          expect(res.results).toEqual([
            { environmentId: peerB, state: "linked", reason: null },
            {
              environmentId: peerLanOnly,
              state: "skipped",
              reason: expect.stringContaining("plain-http LAN"),
            },
            { environmentId: peerOffline, state: "skipped", reason: "Peer offline" },
          ]);
          // Default full-access omits `access` on the wire so older receivers accept it.
          expect(res.mintedRequests.find((r) => r.environmentId === peerB)?.access).toBeUndefined();
        }),
      ),
  );

  it.effect(
    "probes existing links and unlinks before relinking on 401 while keeping fenced access (rows 1.2, 1.4, 1.5)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const fencedLink: PeerLink = {
            environmentId: peerB,
            label: "Mac B",
            urls: ["https://b.example.com"],
            access: "read-only",
            linkedAt: DateTime.subtract(now, { days: 1 }),
            expiresAt: DateTime.add(now, { days: 29 }),
            lastReachedAt: now,
            lastError: null,
          };
          const healthyLink: PeerLink = {
            environmentId: peerC,
            label: "Mac C",
            urls: ["https://c.example.com"],
            access: "full-access",
            linkedAt: DateTime.subtract(now, { days: 1 }),
            expiresAt: DateTime.add(now, { days: 29 }),
            lastReachedAt: now,
            lastError: null,
          };

          const res = yield* runReconcile({
            environments: [
              makeEnv(selfId, "Mac A", [{ kind: "cloudflare", url: "https://a.example.com" }]),
              makeEnv(peerB, "Mac B", [{ kind: "cloudflare", url: "https://b.example.com" }]),
              makeEnv(peerC, "Mac C", [{ kind: "cloudflare", url: "https://c.example.com" }]),
            ],
            initialLinks: [
              { link: fencedLink, token: "revoked-token" },
              { link: healthyLink, token: "healthy-token" },
            ],
            probeStatusByPeer: {
              [peerB]: 401,
              [peerC]: 200,
            },
          });

          // One authenticated probe per existing link.
          expect(res.probeCalls).toEqual(
            expect.arrayContaining([
              { url: "https://b.example.com/mcp", auth: "Bearer revoked-token" },
              { url: "https://c.example.com/mcp", auth: "Bearer healthy-token" },
            ]),
          );
          // Revoked fenced link: unlinked FIRST, then relinked at its original read-only access!
          expect(res.events).toEqual([`unlink:${peerB}`, `link:${peerB}:read-only`]);
          expect(res.stored.get(peerB)?.link.access).toBe("read-only");
          expect(res.mintedRequests).toEqual([
            { environmentId: peerB, access: "read-only", url: "https://b.example.com" },
          ]);
          // Healthy link untouched.
          expect(res.stored.get(peerC)?.token).toBe("healthy-token");
        }),
      ),
  );

  it.effect(
    "relinks expired fenced links at their original access level and leaves offline expired fenced links intact (rows 1.3, 1.5, 1.6)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const expiredOnline: PeerLink = {
            environmentId: peerB,
            label: "Mac B",
            urls: ["https://b.example.com"],
            access: "approval-required",
            linkedAt: DateTime.subtract(now, { days: 31 }),
            expiresAt: DateTime.subtract(now, { days: 1 }),
            lastReachedAt: null,
            lastError: null,
          };
          const expiredOffline: PeerLink = {
            environmentId: peerOffline,
            label: "Offline Mac",
            urls: ["https://offline.example.com"],
            access: "read-only",
            linkedAt: DateTime.subtract(now, { days: 31 }),
            expiresAt: DateTime.subtract(now, { days: 1 }),
            lastReachedAt: null,
            lastError: null,
          };

          const res = yield* runReconcile({
            environments: [
              makeEnv(selfId, "Mac A", [{ kind: "cloudflare", url: "https://a.example.com" }]),
              makeEnv(peerB, "Mac B", [{ kind: "cloudflare", url: "https://b.example.com" }]),
              makeEnv(peerOffline, "Offline Mac", [
                { kind: "cloudflare", url: "https://offline.example.com" },
              ]),
            ],
            initialLinks: [
              { link: expiredOnline, token: "old-b" },
              { link: expiredOffline, token: "old-off" },
            ],
            offlinePeers: new Set([peerOffline]),
          });

          expect(res.events).toEqual([`unlink:${peerB}`, `link:${peerB}:approval-required`]);
          expect(res.stored.get(peerB)?.link.access).toBe("approval-required");
          // Offline expired fenced link was NOT unlinked, preserving its read-only level for when it wakes.
          expect(res.stored.get(peerOffline)?.link.access).toBe("read-only");
        }),
      ),
  );

  it.effect(
    "does nothing when Fleet links on this Mac is off or Mac is removed (D3, row 4.1)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const envs = [
            makeEnv(selfId, "Mac A", [{ kind: "cloudflare", url: "https://a.example.com" }]),
            makeEnv(peerB, "Mac B", [{ kind: "cloudflare", url: "https://b.example.com" }]),
          ];
          const disabled = yield* runReconcile({ enabled: false, environments: envs });
          expect(disabled.events).toEqual([]);
          expect(disabled.stored.size).toBe(0);

          const removed = yield* runReconcile({ removedFromFleet: true, environments: envs });
          expect(removed.events).toEqual([]);
          expect(removed.stored.size).toBe(0);
        }),
      ),
  );
});
