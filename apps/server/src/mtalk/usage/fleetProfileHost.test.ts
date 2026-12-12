import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  PeerLinkError,
  ServerConfigStreamEvent,
  UsageLimitSourceId,
  type UsageHostChoice,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Queue from "effect/Queue";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterEach, vi } from "vite-plus/test";
import * as FleetDiagnostics from "../FleetDiagnostics.ts";
import * as FleetSettings from "../fleetSettings/FleetSettingsService.ts";
import * as Settings from "../../serverSettings.ts";
import * as Power from "../../background/HostPowerMonitor.ts";
import * as ServerConfig from "../../config.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { ServerSecretStore } from "../../auth/ServerSecretStore.ts";
import { DirectEndpoints } from "../../environment/DirectEndpoints.ts";
import { ServerEnvironment } from "../../environment/ServerEnvironment.ts";
import { CloudflareTunnelService } from "../remote/CloudflareTunnelService.ts";
import * as FleetProfile from "../remote/FleetProfileService.ts";
import { MAX_LIVE_TOKENS } from "../remote/feedTokens.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { upsertProfileAndEnvironmentInRepo } from "@t3tools/shared/mtalk/githubApp";
import { usageHostRecord } from "./hostFile.ts";
import { usageHostConfigUpdates } from "./hostConfigStream.ts";

vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  hostname: () => "Cedar Mac",
}));
afterEach(() => vi.unstubAllGlobals());
const cedar = EnvironmentId.make("cedar");
const birch = EnvironmentId.make("birch");
const old = usageHostRecord(cedar, "Cedar Mac", "2026-12-04T00:00:00.000Z");
const decodeEvent = Schema.decodeUnknownSync(ServerConfigStreamEvent);
const encodeEvent = Schema.encodeSync(ServerConfigStreamEvent);

function repoNetwork() {
  const files = new Map<string, { content: string; sha: string }>();
  let sequence = 0;
  let fail = false;
  let user = { id: 1, login: "example" };
  let userOAuthClientId: string | null = "fake-client";
  let refreshHandler:
    | ((refreshToken: string) => {
        access_token: string;
        refresh_token?: string;
        expires_in?: number;
      })
    | null = null;
  let gate: {
    suffix: string;
    entered: ReturnType<typeof Promise.withResolvers<void>>;
    release: ReturnType<typeof Promise.withResolvers<void>>;
  } | null = null;
  const json = (value: unknown, headers?: Record<string, string>) =>
    new Response(JSON.stringify(value), headers ? { headers } : undefined);
  const network = vi.fn<typeof fetch>(async (request, init) => {
    const url = String(request);
    if (fail) return new Response("unreachable", { status: 503 });
    let response: Response;
    if (url.endsWith("/login/oauth/access_token")) {
      const body = typeof init?.body === "string" ? init.body : "";
      if (body.includes("grant_type=refresh_token") && refreshHandler) {
        const params = new URLSearchParams(body);
        response = json(refreshHandler(params.get("refresh_token") ?? ""));
      } else {
        response = json({ access_token: "fake-token" });
      }
    } else if (url.endsWith("/user")) {
      response = json(
        user,
        userOAuthClientId !== null ? { "X-OAuth-Client-Id": userOAuthClientId } : undefined,
      );
    } else if (url.endsWith("/user/installations?per_page=100"))
      response = json({ installations: [{ id: 1 }] });
    else if (url.includes("/user/installations/1/repositories"))
      response = json({
        repositories: ["mtalk-config", "alternate-config"].map((name, index) => ({
          id: index + 1,
          name,
          full_name: `example/${name}`,
          html_url: `https://example.com/${name}`,
          private: true,
          owner: { login: "example" },
        })),
      });
    else {
      const path = url.split("/repos/example/")[1];
      if (path === "mtalk-config" || path === "alternate-config") {
        return json({
          id: path === "mtalk-config" ? 1 : 2,
          private: true,
          full_name: "example/" + path,
        });
      }
      if (!path) throw new Error(`Unexpected fixture request ${url}`);
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        const current = files.get(path);
        if ((current?.sha ?? undefined) !== body.sha)
          return new Response("conflict", { status: 409 });
        const sha = String(++sequence);
        files.set(path, { content: Buffer.from(body.content, "base64").toString("utf8"), sha });
        response = json({ content: { sha } });
      } else if (init?.method === "DELETE") {
        const body = JSON.parse(String(init.body));
        const current = files.get(path);
        if (!current) response = new Response("", { status: 404 });
        else if (current.sha !== body.sha) response = new Response("conflict", { status: 409 });
        else {
          files.delete(path);
          response = json({});
        }
      } else if (path.endsWith("/contents/environments") || path.endsWith("/contents/removed")) {
        const dirName = path.endsWith("/contents/removed") ? "removed" : "environments";
        const prefix = `${path}/`;
        response = json(
          [...files.keys()]
            .filter((key) => key.startsWith(prefix))
            .map((key) => ({
              type: "file",
              name: key.slice(prefix.length),
              path: `${dirName}/${key.slice(prefix.length)}`,
            })),
        );
      } else {
        const file = files.get(path);
        response = file
          ? json({
              type: "file",
              sha: file.sha,
              encoding: "base64",
              content: Buffer.from(file.content).toString("base64"),
            })
          : new Response("", { status: 404 });
      }
    }
    if (gate && url.endsWith(gate.suffix) && init?.method !== "PUT") {
      const held = gate;
      gate = null;
      held.entered.resolve();
      await held.release.promise;
    }
    return response;
  });
  return {
    network,
    fail: (value: boolean) => {
      fail = value;
    },
    signInAs: (next: { id: number; login: string }) => {
      user = next;
    },
    setUserOAuthClientId: (next: string | null) => {
      userOAuthClientId = next;
    },
    onRefresh: (
      handler: (refreshToken: string) => {
        access_token: string;
        refresh_token?: string;
        expires_in?: number;
      },
    ) => {
      refreshHandler = handler;
    },
    host: (choice: UsageHostChoice, file = "usage-host.json") =>
      files.set(`mtalk-config/contents/${file}`, {
        content: JSON.stringify(choice),
        sha: String(++sequence),
      }),
    read: (file: string) => {
      const stored = files.get(`mtalk-config/contents/${file}`);
      return stored ? JSON.parse(stored.content) : null;
    },
    writeFile: (file: string, value: unknown) =>
      files.set(`mtalk-config/contents/${file}`, {
        content: JSON.stringify(value),
        sha: String(++sequence),
      }),
    deleteFile: (file: string) => files.delete(`mtalk-config/contents/${file}`),
    hold: (suffix: string) => {
      const held = {
        suffix,
        entered: Promise.withResolvers<void>(),
        release: Promise.withResolvers<void>(),
      };
      gate = held;
      return {
        entered: Effect.promise(() => held.entered.promise),
        release: () => held.release.resolve(),
      };
    },
  };
}

const fixture = Effect.fn("test.fleetProfileHost.fixture")(function* (options?: {
  readonly tunnelUrl?: string | null;
  readonly failFirstUnlink?: boolean;
}) {
  const network = repoNetwork();
  vi.stubGlobal("fetch", network.network);
  const config = yield* ServerConfig.ServerConfig;
  const secrets = new Map<string, Uint8Array>();
  const secretStore = ServerSecretStore.of({
    get: (name) => Effect.sync(() => Option.fromUndefinedOr(secrets.get(name))),
    set: (name, bytes) =>
      Effect.sync(() => {
        secrets.set(name, bytes);
      }),
    create: () => Effect.die("unused"),
    getOrCreateRandom: () => Effect.die("unused"),
    remove: (name) =>
      Effect.sync(() => {
        secrets.delete(name);
      }),
  });
  const revocations = yield* Ref.make(0);
  const activeSessions: Array<{
    readonly sessionId: string;
    readonly subject: string;
    readonly client: { readonly label?: string };
  }> = [];
  const revokedSessionIds: string[] = [];
  const unlinkedPeers: string[] = [];
  const dependencies = Layer.mergeAll(
    Layer.mock(EnvironmentAuth.EnvironmentAuth)({
      otherSessionRevocationCount: Ref.get(revocations),
      listSessions: () => Effect.succeed(activeSessions as never),
      revokeSession: (sessionId) =>
        Effect.sync(() => {
          revokedSessionIds.push(sessionId);
          return true;
        }),
      listPairingLinks: () => Effect.succeed([]),
      revokePairingLink: () => Effect.succeed(true),
    }),
    Layer.mock(PeerLinks.PeerLinks)({
      unlink: (environmentId) =>
        Effect.gen(function* () {
          unlinkedPeers.push(environmentId);
          if (options?.failFirstUnlink && unlinkedPeers.length === 1) {
            return yield* new PeerLinkError({ reason: "storage", message: "Try again" });
          }
          return { removed: true, endedThere: true };
        }),
    }),
    Layer.succeed(ServerConfig.ServerConfig, config),
    Layer.succeed(ServerSecretStore, secretStore),
    Layer.succeed(ServerEnvironment, {
      getEnvironmentId: Effect.succeed(cedar),
      getDescriptor: Effect.die("unused"),
    }),
    Layer.succeed(DirectEndpoints, {
      resolveAvailable: () => Effect.succeed([]),
      resolve: () => Effect.succeed([]),
    }),
    Layer.succeed(CloudflareTunnelService, {
      getPublicUrl: () => Effect.succeed(options?.tunnelUrl ?? null),
      status: () => Effect.die("unused"),
      configure: () => Effect.die("unused"),
      disconnect: () => Effect.die("unused"),
    }),
  );
  const start = Effect.fn("test.fleetProfileHost.start")(function* () {
    const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
      Scope.close(scope, Exit.void),
    );
    const context = yield* Layer.buildWithScope(
      FleetProfile.layer.pipe(
        Layer.provideMerge(FleetDiagnostics.layer),
        Layer.provide(dependencies),
      ),
      scope,
    );
    return {
      context,
      service: Context.get(context, FleetProfile.FleetProfileService),
      stop: Scope.close(scope, Exit.void),
    };
  });
  const first = yield* start();
  const signIn = first.service.pollDeviceAuth({
    githubClientId: "fake-client",
    deviceCode: "fake-code",
  });
  /** What the GitHub exchange route does for purpose `feed`: check the owner, then issue. */
  const issue = Effect.gen(function* () {
    const verified = yield* first.service.verifyOwnerToken("fake-token");
    if (!verified.ok) return yield* Effect.die(verified.message);
    return yield* first.service.issueFeedToken(verified.fence);
  });
  return {
    ...network,
    ...first,
    start,
    signIn,
    issue,
    secrets,
    activeSessions,
    revokedSessionIds,
    unlinkedPeers,
    revokeAllOthers: Ref.update(revocations, (count) => count + 1),
  };
});
const provided = <A, E, R>(effect: Effect.Effect<A, E, R | ServerConfig.ServerConfig>) =>
  effect.pipe(
    Effect.provide(
      ServerConfig.layerTest("/example/project", { prefix: "mtalk-host-service-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
    Effect.scoped,
  );

it.effect(
  "enrolls only a current verified Codex credential and rejects edits after a fleet switch",
  () =>
    provided(
      Effect.gen(function* () {
        const f = yield* fixture();
        const sync = f.service.codexAccounts;
        expect((yield* sync()).destination).toBeNull();
        yield* f.signIn;
        const { destination, machines } = yield* sync();
        expect(machines.map((item) => item.environmentId)).toContain(cedar);
        const sourceId = UsageLimitSourceId.make("local");
        const entry = {
          id: "private.json",
          revision: "r1",
          name: "private.json",
          provider: "codex",
          email: " Work@Example.test ",
          workspaceId: "work",
          configurable: true,
          disabled: true,
        };
        const list = () =>
          Effect.succeed({
            sourceId,
            hubRevision: "v1",
            label: "Local",
            targetedRecovery: false,
            accounts: [entry],
            pending: [],
            waitingElsewhere: [],
          });
        const action = {
          action: "enroll",
          destination: destination!,
          sourceId,
          hubRevision: "v1",
          accountId: entry.id,
          revision: entry.revision,
          targets: [{ environmentId: cedar, sourceId }],
        } as const;
        for (const change of [
          { hubRevision: "stale" },
          { revision: "stale" },
          { targets: [{ environmentId: birch }] },
        ]) {
          yield* sync({ ...action, ...change }, list).pipe(Effect.flip);
        }
        for (const invalid of [
          { provider: "claude" },
          { configurable: false },
          { error: "unavailable" },
        ]) {
          yield* sync(action, () =>
            list().pipe(
              Effect.map((view) => ({
                ...view,
                accounts: [{ ...entry, ...invalid }],
              })),
            ),
          ).pipe(Effect.flip);
        }
        expect(f.read("codex-accounts.json")).toBeNull();
        const row = { email: "work@example.test", workspaceId: "work", targets: action.targets };
        expect((yield* sync(action, list)).accounts).toEqual([row]);
        expect(f.read("codex-accounts.json").accounts).toEqual([row]);
        const remove = {
          action: "update",
          previous: row,
          targets: [],
          destination: destination!,
        } as const;
        expect((yield* sync(remove)).accounts).toEqual([]);
        yield* sync(remove).pipe(Effect.flip);
        yield* f.service.configure({ configRepoFullName: "example/alternate-config" });
        yield* sync().pipe(Effect.flip);
        yield* f.service.syncNow();
        yield* sync(action, list).pipe(Effect.flip);
        expect((yield* sync()).accounts).toEqual([]);
      }),
    ),
);

it.effect(
  "allows unchanged assignments to a departed Mac but rejects adding or retargeting it",
  () =>
    provided(
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.signIn;
        const oldTarget = { environmentId: birch, sourceId: UsageLimitSourceId.make("old") };
        const row = { email: "a@example.test", targets: [oldTarget] };
        f.writeFile("codex-accounts.json", {
          version: 1,
          savedAt: "2026-12-11T00:00:00.000Z",
          accounts: [row],
        });
        const { destination } = yield* f.service.codexAccounts();
        const update = { action: "update", destination: destination!, previous: row } as const;
        yield* f.service
          .codexAccounts({ ...update, targets: [{ environmentId: birch }] })
          .pipe(Effect.flip);
        const targets = [oldTarget, { environmentId: cedar }];
        const edited = yield* f.service.codexAccounts({ ...update, targets });
        expect(edited.accounts).toEqual([{ ...row, targets }]);
        const kept = yield* f.service.codexAccounts({
          ...update,
          previous: edited.accounts[0]!,
          targets: [{ environmentId: cedar }],
        });
        yield* f.service
          .codexAccounts({ ...update, previous: kept.accounts[0]!, targets })
          .pipe(Effect.flip);
        expect(f.read("codex-accounts.json").accounts).toEqual(kept.accounts);
      }),
    ),
);

it.effect("signing out while a roster edit is reading GitHub prevents its write", () =>
  provided(
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.signIn;
      const row = { email: "work@example.test", targets: [{ environmentId: cedar }] };
      f.writeFile("codex-accounts.json", {
        version: 1,
        savedAt: "2026-12-11T00:00:00.000Z",
        accounts: [row],
      });
      const { destination } = yield* f.service.codexAccounts();
      const gate = f.hold("/contents/codex-accounts.json");
      const write = yield* f.service
        .codexAccounts({ action: "update", previous: row, targets: [], destination: destination! })
        .pipe(Effect.flip, Effect.forkChild);
      yield* gate.entered;
      yield* f.service.signOut();
      gate.release();
      yield* Fiber.join(write);
      expect(f.read("codex-accounts.json").accounts).toEqual([row]);
    }),
  ),
);

it.effect(
  "hides host and write eligibility while signed out or sync failed, and clears on sign-out and repo change",
  () =>
    provided(
      Effect.gen(function* () {
        const f = yield* fixture();
        expect(yield* f.service.usageHostState).toEqual({
          mtalkUsageHost: null,
          mtalkUsageHostWritable: false,
          mtalkSearchHost: null,
        });
        f.host(old);
        yield* f.signIn;
        expect(yield* f.service.usageHostState).toEqual({
          mtalkUsageHost: old,
          mtalkUsageHostWritable: true,
          mtalkSearchHost: null,
        });
        f.fail(true);
        yield* f.service.setUsageHost(null).pipe(Effect.flip);
        expect((yield* f.service.usageHostState).mtalkUsageHost).toEqual(old);
        yield* f.service.syncNow().pipe(Effect.flip);
        expect(yield* f.service.usageHostState).toEqual({
          mtalkUsageHost: null,
          mtalkUsageHostWritable: false,
          mtalkSearchHost: null,
        });
        f.fail(false);
        yield* f.service.syncNow();
        expect((yield* f.service.usageHostState).mtalkUsageHost).toEqual(old);
        yield* f.service.configure({ configRepoFullName: "example/alternate-config" });
        expect((yield* f.service.usageHostState).mtalkUsageHost).toBeNull();
        yield* f.service.configure({ configRepoFullName: "example/mtalk-config" });
        yield* f.service.syncNow();
        yield* f.service.signOut();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        expect(
          JSON.parse(yield* fs.readFileString(path.join(config.stateDir, "mtalk-profile.json")))
            .usageHost,
        ).toBeNull();
        expect(yield* f.service.usageHostState).toEqual({
          mtalkUsageHost: null,
          mtalkUsageHostWritable: false,
          mtalkSearchHost: null,
        });
        yield* f.stop;
        const restarted = yield* f.start();
        expect((yield* restarted.service.usageHostState).mtalkUsageHost).toBeNull();
      }),
    ),
);

it.effect(
  "search-host.json is read, set and cleared on its own, routes through sync errors, and drops on sign-out",
  () =>
    provided(
      Effect.gen(function* () {
        const f = yield* fixture();
        f.host(old);
        f.host(usageHostRecord(birch, "Birch Mac", "2026-12-04T00:00:00.000Z"), "search-host.json");
        yield* f.signIn;
        expect((yield* f.service.usageHostState).mtalkSearchHost?.environmentId).toBe(birch);
        const view = yield* f.service.searchHostView;
        expect(view).toMatchObject({ localEnvironmentId: cedar, fleetKnown: true });
        expect(view.searchHost?.environmentId).toBe(birch);
        expect(view.environments.map((entry) => entry.environmentId)).toEqual([cedar]);

        const saved = yield* f.service.setSearchHost(cedar);
        expect(saved).toMatchObject({ version: 1, environmentId: cedar, label: "Cedar Mac" });
        expect(f.read("search-host.json")).toEqual(saved);
        // The usage host file is untouched by the search host write.
        expect(f.read("usage-host.json")).toEqual(old);
        expect((yield* f.service.usageHostState).mtalkUsageHost).toEqual(old);

        f.fail(true);
        yield* f.service.syncNow().pipe(Effect.flip);
        // Writes are refused while sync fails, but clients still route to the known host.
        expect(yield* f.service.usageHostState).toMatchObject({
          mtalkUsageHostWritable: false,
          mtalkSearchHost: saved,
        });
        f.fail(false);

        const cleared = yield* f.service.setSearchHost(null);
        expect(cleared.environmentId).toBeNull();
        expect(cleared.automatic).toBe(true);
        expect(f.read("search-host.json")).toEqual(cleared);
        expect((yield* f.service.searchHostView).searchHost?.environmentId).toBeNull();
        yield* f.service.setSearchHost(birch).pipe(Effect.flip);

        yield* f.service.setSearchHost(cedar);
        yield* f.service.signOut();
        expect((yield* f.service.searchHostView).searchHost).toBeNull();
        expect((yield* f.service.usageHostState).mtalkSearchHost).toBeNull();
      }),
    ),
);

it.effect("issues feed tokens that verify until they expire and reject anything else", () =>
  provided(
    Effect.gen(function* () {
      const f = yield* fixture();
      // Signed out, nothing is verified or issued.
      expect(yield* f.service.verifyOwnerToken("fake-token")).toMatchObject({
        ok: false,
        code: "owner_not_configured",
      });
      yield* f.service.issueFeedToken({ ownerGithubId: 1, authGeneration: 0 }).pipe(Effect.flip);
      yield* f.signIn;
      const issued = yield* f.issue;
      expect(yield* f.service.verifyFeedToken(issued.token)).toBe(true);
      expect(yield* f.service.verifyFeedToken(`${issued.token}x`)).toBe(false);
      expect(yield* f.service.verifyFeedToken("fake-token")).toBe(false);
      yield* TestClock.adjust("6 days");
      expect(yield* f.service.verifyFeedToken(issued.token)).toBe(true);
      yield* TestClock.adjust("1 day");
      expect(yield* f.service.verifyFeedToken(issued.token)).toBe(false);
      const fresh = yield* f.issue;
      yield* f.stop;
      const restarted = yield* f.start();
      expect(yield* restarted.service.verifyFeedToken(fresh.token)).toBe(false);
    }),
  ),
);

it.effect(`keeps at most ${MAX_LIVE_TOKENS} feed tokens, dropping the oldest first`, () =>
  provided(
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.signIn;
      const issued = yield* Effect.forEach(
        Array.from({ length: MAX_LIVE_TOKENS + 1 }),
        () => f.issue,
      );
      const live = yield* Effect.forEach(issued, (entry) => f.service.verifyFeedToken(entry.token));
      expect(live[0]).toBe(false);
      expect(live.slice(1).every(Boolean)).toBe(true);
    }),
  ),
);

it.effect("sign-out, a new owner and revoking all other sessions end every feed token", () =>
  provided(
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.signIn;
      const beforeSignOut = yield* f.issue;
      yield* f.service.signOut();
      yield* f.signIn;
      expect(yield* f.service.verifyFeedToken(beforeSignOut.token)).toBe(false);

      const beforeOwnerChange = yield* f.issue;
      expect(yield* f.service.verifyFeedToken(beforeOwnerChange.token)).toBe(true);
      f.signInAs({ id: 2, login: "someone-else" });
      yield* f.signIn;
      expect(yield* f.service.verifyFeedToken(beforeOwnerChange.token)).toBe(false);

      const beforeRevoke = yield* f.issue;
      expect(yield* f.service.verifyFeedToken(beforeRevoke.token)).toBe(true);
      yield* f.revokeAllOthers;
      expect(yield* f.service.verifyFeedToken(beforeRevoke.token)).toBe(false);
      const afterRevoke = yield* f.issue;
      expect(yield* f.service.verifyFeedToken(afterRevoke.token)).toBe(true);
    }),
  ),
);

it.effect("a GitHub check still waiting when the sign-in ends never mints a feed token", () =>
  provided(
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.signIn;
      const checkWhile = Effect.fn("test.checkWhile")(function* <E>(
        end: Effect.Effect<unknown, E>,
      ) {
        const held = f.hold("/user");
        const check = yield* f.service.verifyOwnerToken("fake-token").pipe(Effect.forkChild);
        yield* held.entered;
        yield* end;
        held.release();
        return yield* Fiber.join(check);
      });

      // GitHub answers for the right owner, but only after the sign-in it was asked under ended.
      expect(yield* checkWhile(f.service.signOut().pipe(Effect.andThen(f.signIn)))).toMatchObject({
        ok: false,
        code: "owner_changed",
      });
      expect(yield* checkWhile(f.revokeAllOthers)).toMatchObject({
        ok: false,
        code: "owner_changed",
      });
      const ownerChange = Effect.sync(() => f.signInAs({ id: 2, login: "someone-else" })).pipe(
        Effect.andThen(f.signIn),
      );
      expect(yield* checkWhile(ownerChange)).toMatchObject({ ok: false, code: "owner_changed" });

      // A check that passed cannot mint once the sign-in it passed under has ended.
      const passed = yield* f.service.verifyOwnerToken("fake-token");
      if (!passed.ok) return yield* Effect.die("expected the owner check to pass");
      yield* f.revokeAllOthers;
      const refused = yield* f.service.issueFeedToken(passed.fence).pipe(Effect.flip);
      expect(refused._tag).toBe("OwnerAuthChanged");
      const again = yield* f.service.verifyOwnerToken("fake-token");
      if (!again.ok) return yield* Effect.die("expected the owner check to pass");
      yield* f.service.signOut();
      yield* f.service.issueFeedToken(again.fence).pipe(Effect.flip);
    }),
  ),
);

it.effect("switching the config repo away and back still waits for a fresh search-host.json", () =>
  provided(
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.signIn;
      expect((yield* f.service.searchHostView).searchHostKnown).toBe(true);
      yield* f.service.configure({ configRepoFullName: "example/alternate-config" });
      yield* f.service.configure({ configRepoFullName: "example/mtalk-config" });
      expect((yield* f.service.searchHostView).searchHostKnown).toBe(false);
      yield* f.service.syncNow();
      expect((yield* f.service.searchHostView).searchHostKnown).toBe(true);
    }),
  ),
);

it.effect(
  "the search host stays unknown until search-host.json is read from the current repo",
  () =>
    provided(
      Effect.gen(function* () {
        const f = yield* fixture();
        // A profile saved before search hosts existed: synced, but search-host.json never read.
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const profilePath = path.join(config.stateDir, "mtalk-profile.json");
        yield* f.signIn;
        const saved = JSON.parse(yield* fs.readFileString(profilePath));
        expect(saved.searchHostSyncedFor).toBe("example/mtalk-config");
        yield* f.stop;
        const { searchHostSyncedFor: _dropped, searchHost: _host, ...legacy } = saved;
        yield* fs.writeFileString(profilePath, JSON.stringify(legacy));
        const held = f.hold("/user/installations?per_page=100");
        const upgraded = yield* f.start();
        yield* held.entered;
        expect(yield* upgraded.service.searchHostView).toMatchObject({
          fleetKnown: true,
          searchHostKnown: false,
        });
        held.release();
        yield* upgraded.service.syncNow();
        expect((yield* upgraded.service.searchHostView).searchHostKnown).toBe(true);

        yield* upgraded.service.configure({ configRepoFullName: "example/alternate-config" });
        expect((yield* upgraded.service.searchHostView).searchHostKnown).toBe(false);
        yield* upgraded.service.syncNow();
        expect((yield* upgraded.service.searchHostView).searchHostKnown).toBe(true);
      }),
    ),
);

it.effect(
  "a save landing mid-sync survives the stale read, and a later stale sync cannot revert it",
  () =>
    provided(
      Effect.gen(function* () {
        const f = yield* fixture();
        f.host(old);
        yield* f.signIn;
        const held = f.hold("/contents/usage-host.json");
        const sync = yield* f.service.syncNow().pipe(Effect.forkChild);
        yield* held.entered;
        const saved = yield* f.service.setUsageHost(null);
        held.release();
        yield* Fiber.join(sync);
        expect((yield* f.service.usageHostState).mtalkUsageHost).toEqual(saved);
        f.host(old);
        yield* f.service.syncNow();
        expect((yield* f.service.usageHostState).mtalkUsageHost).toEqual(saved);
      }),
    ),
);

it.effect(
  "persisted host survives restart before the next sync returns, but is hidden without credentials",
  () =>
    provided(
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.signIn;
        const saved = yield* f.service.setUsageHost(cedar);
        yield* f.stop;
        const held = f.hold("/user/installations?per_page=100");
        const restarted = yield* f.start();
        yield* held.entered;
        expect((yield* restarted.service.usageHostState).mtalkUsageHost).toEqual(saved);
        held.release();
        yield* restarted.stop;
        f.secrets.clear();
        const signedOut = yield* f.start();
        expect(yield* signedOut.service.usageHostState).toEqual({
          mtalkUsageHost: null,
          mtalkUsageHostWritable: false,
          mtalkSearchHost: null,
        });
      }),
    ),
);

it.effect(
  "set emits settingsUpdated with the host and eligibility, without a reconnect duplicate",
  () =>
    provided(
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.signIn;
        const initial = yield* f.service.usageHostState;
        const subscribed = yield* Deferred.make<void>();
        const updates = usageHostConfigUpdates(
          f.service.usageHostChanges.pipe(
            Stream.tap(() => Deferred.succeed(subscribed, undefined)),
          ),
          initial,
          Effect.succeed(DEFAULT_SERVER_SETTINGS),
        );
        const pushed = yield* updates.pipe(
          Stream.map((event) => decodeEvent(encodeEvent(event))),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(subscribed);
        const saved = yield* f.service.setUsageHost(cedar);
        expect(yield* Fiber.join(pushed)).toMatchObject([
          {
            type: "settingsUpdated",
            payload: { mtalkUsageHost: saved, mtalkUsageHostWritable: true },
          },
        ]);
      }),
    ),
);

it.effect(
  "config updates suppress the replayed initial report but keep changes during snapshot delivery",
  () =>
    Effect.gen(function* () {
      const initial = { mtalkUsageHost: old, mtalkUsageHostWritable: true, mtalkSearchHost: null };
      expect(
        yield* usageHostConfigUpdates(
          Stream.make(initial, { ...initial, mtalkUsageHost: { ...old } }),
          initial,
          Effect.succeed(DEFAULT_SERVER_SETTINGS),
        ).pipe(Stream.runCollect),
      ).toEqual([]);
      const changed = {
        ...initial,
        mtalkUsageHost: usageHostRecord(null, null, "2026-12-04T00:01:00.000Z"),
      };
      expect(
        yield* usageHostConfigUpdates(
          Stream.succeed(changed),
          initial,
          Effect.succeed(DEFAULT_SERVER_SETTINGS),
        ).pipe(Stream.runCollect),
      ).toMatchObject([{ type: "settingsUpdated", payload: changed }]);
    }),
);

it.effect("syncs the fleet once when a chosen Mac is missing before saving or failing", () =>
  provided(
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.signIn;
      yield* Effect.promise(() =>
        upsertProfileAndEnvironmentInRepo(
          {
            accessToken: "fake-token",
            owner: "example",
            repo: "mtalk-config",
            profileDoc: {
              version: 1,
              ownerGithubId: 1,
              ownerLogin: "example",
              updatedAt: old.savedAt,
            },
            environmentDoc: {
              version: 1,
              environmentId: birch,
              label: "Birch Mac",
              platform: "darwin",
              endpoints: [],
              updatedAt: old.savedAt,
            },
          },
          f.network,
        ),
      );
      const syncs = () =>
        f.network.mock.calls.filter(([url]) =>
          String(url).endsWith("/user/installations?per_page=100"),
        ).length;
      const before = syncs();
      expect(yield* f.service.setUsageHost(birch)).toMatchObject({
        environmentId: birch,
        label: "Birch Mac",
      });
      expect(syncs()).toBe(before + 1);
      const beforeMissing = syncs();
      yield* f.service.setUsageHost(EnvironmentId.make("missing")).pipe(Effect.flip);
      expect(syncs()).toBe(beforeMissing + 1);
    }),
  ),
);

it.effect("fleet sync propagates a newer saved host from the repo", () =>
  provided(
    Effect.gen(function* () {
      const f = yield* fixture();
      f.host(old);
      yield* f.signIn;
      expect((yield* f.service.usageHostState).mtalkUsageHost).toEqual(old);
      const newer = usageHostRecord(birch, "Birch Mac", "2026-12-04T00:01:00.000Z");
      f.host(newer);
      yield* f.service.syncNow();
      expect((yield* f.service.usageHostState).mtalkUsageHost).toEqual(newer);
    }),
  ),
);

it.effect(
  "verifyOwnerToken refuses tokens from other GitHub apps or without X-OAuth-Client-Id",
  () =>
    provided(
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.signIn;

        expect(yield* f.service.verifyOwnerToken("fake-token")).toMatchObject({ ok: true });

        // Token from gh CLI or another OAuth/GitHub app.
        f.setUserOAuthClientId("178c6fc778ccc68e1d6a");
        expect(yield* f.service.verifyOwnerToken("gh-cli-token")).toMatchObject({
          ok: false,
          status: 403,
          code: "github_app_mismatch",
          message: expect.stringContaining("Sign in again with the fleet's GitHub app"),
        });

        // Personal access token (no X-OAuth-Client-Id header).
        f.setUserOAuthClientId(null);
        expect(yield* f.service.verifyOwnerToken("ghp-pat-token")).toMatchObject({
          ok: false,
          status: 403,
          code: "github_app_mismatch",
          message: expect.stringContaining("Sign in again with the fleet's GitHub app"),
        });
      }),
    ),
);

it.effect("single-flights concurrent GitHub token refreshes and never resurrects on sign-out", () =>
  provided(
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.signIn;
      const seenRefreshTokens: string[] = [];
      f.onRefresh((refreshToken) => {
        seenRefreshTokens.push(refreshToken);
        return {
          access_token: "refreshed-token",
          refresh_token: "rotated-refresh",
          expires_in: 28_800,
        };
      });
      // Seed an expiring token so concurrent sync calls both need a refresh.
      f.secrets.set(
        FleetProfile.MTALK_GITHUB_AUTH_SECRET_NAME,
        Buffer.from(
          JSON.stringify({
            accessToken: "expiring-token",
            refreshToken: "initial-refresh",
            expiresAtEpochMs: 1_000,
            refreshTokenExpiresAtEpochMs: null,
          }),
          "utf8",
        ),
      );
      const held = f.hold("/login/oauth/access_token");
      const firstSync = yield* f.service.syncNow().pipe(Effect.forkChild);
      const secondSync = yield* f.service.syncNow().pipe(Effect.forkChild);
      yield* held.entered;
      held.release();
      yield* Fiber.join(firstSync);
      yield* Fiber.join(secondSync);
      expect(seenRefreshTokens).toEqual(["initial-refresh"]);
      const saved = JSON.parse(
        Buffer.from(f.secrets.get(FleetProfile.MTALK_GITHUB_AUTH_SECRET_NAME)!).toString("utf8"),
      ) as { accessToken: string; refreshToken: string };
      expect(saved.accessToken).toBe("refreshed-token");
      expect(saved.refreshToken).toBe("rotated-refresh");

      // A refresh still in flight when signOut runs must not resurrect the stored token.
      f.secrets.set(
        FleetProfile.MTALK_GITHUB_AUTH_SECRET_NAME,
        Buffer.from(
          JSON.stringify({
            accessToken: "expiring-again",
            refreshToken: "refresh-before-signout",
            expiresAtEpochMs: 1_000,
            refreshTokenExpiresAtEpochMs: null,
          }),
          "utf8",
        ),
      );
      const heldSignOut = f.hold("/login/oauth/access_token");
      const racingSync = yield* f.service.syncNow().pipe(Effect.forkChild);
      yield* heldSignOut.entered;
      yield* f.service.signOut();
      heldSignOut.release();
      yield* Fiber.join(racingSync);
      expect(f.secrets.has(FleetProfile.MTALK_GITHUB_AUTH_SECRET_NAME)).toBe(false);
    }),
  ),
);

it.effect(
  "removal writes marker first, revokes inbound peer-link sessions and feed tokens (D6), blocks resurrection, and sign-out removes (D1)",
  () =>
    provided(
      Effect.gen(function* () {
        const f = yield* fixture({ tunnelUrl: "https://cedar.example.com" });
        f.writeFile("environments/birch.json", {
          version: 1,
          environmentId: birch,
          label: "Birch Mac",
          platform: "darwin",
          endpoints: [{ kind: "cloudflare", url: "https://birch.example.com" }],
          updatedAt: "2026-12-08T00:00:00.000Z",
          autoLink: true,
        });
        yield* f.signIn;

        // D5: birch < cedar lexicographically, so birch was automatically picked as search host!
        expect((yield* f.service.searchHostView).searchHost).toMatchObject({
          environmentId: birch,
          automatic: true,
        });

        // Simulate an inbound fleet peer-link session (and a non-peer browser session) + feed token.
        f.activeSessions.push(
          {
            sessionId: "sess-peer-1",
            subject: "mcp-client",
            client: { label: "mTalk · Birch Mac" },
          },
          { sessionId: "sess-browser", subject: "browser", client: { label: "Chrome" } },
        );
        const feedToken = yield* f.issue;
        expect(yield* f.service.verifyFeedToken(feedToken.token)).toBe(true);

        // Another device writes a removal marker for birch (row 4.2 / 4.3).
        f.writeFile("removed/birch.json", {
          version: 1,
          environmentId: birch,
          label: "Birch Mac",
          removedAt: "2026-12-08T01:00:00.000Z",
        });
        yield* f.service.syncNow();

        // D6: inbound peer-link session revoked, browser session untouched, feed token invalidated,
        // outbound link to birch unlinked.
        expect(f.revokedSessionIds).toEqual(["sess-peer-1"]);
        expect(yield* f.service.verifyFeedToken(feedToken.token)).toBe(false);
        expect(f.unlinkedPeers).toContain(birch);
        const retry = yield* f.service
          .mintRemotePairing({
            purpose: "peer-link",
            expectedEnvironmentId: birch,
            targetBaseUrl: "https://birch.example.com",
          })
          .pipe(Effect.result);
        expect(retry._tag).toBe("Failure");
        expect(
          f.network.mock.calls.some(([url]) => String(url).startsWith("https://birch.example.com")),
        ).toBe(false);
        // D5 (row 5.2): automatic search host re-picked to cedar since birch was removed!
        expect((yield* f.service.searchHostView).searchHost).toMatchObject({
          environmentId: cedar,
          automatic: true,
        });

        // Next sync with the same marker does NOT revoke again.
        const freshFeed = yield* f.issue;
        yield* f.service.syncNow();
        expect(yield* f.service.verifyFeedToken(freshFeed.token)).toBe(true);
        expect(f.revokedSessionIds).toEqual(["sess-peer-1"]);

        // Row 4.1 & 4.4: removing this Mac writes marker, deletes file, and deletes resurrected files.
        const removedSelf = yield* f.service.removeEnvironment(cedar);
        expect(removedSelf.removedFromFleet).toBe(true);
        expect(f.read("removed/cedar.json")).toMatchObject({ environmentId: cedar });
        expect(f.read("environments/cedar.json")).toBeNull();
        // Resurrect file externally -> next sync deletes it and never republishes.
        f.writeFile("environments/cedar.json", {
          version: 1,
          environmentId: cedar,
          label: "Cedar Mac",
          platform: "darwin",
          endpoints: [{ kind: "cloudflare", url: "https://cedar.example.com" }],
          updatedAt: "2026-12-08T02:00:00.000Z",
        });
        yield* f.service.syncNow();
        expect(f.read("environments/cedar.json")).toBeNull();

        // Row 4.5: rejoinFleet clears the marker and republishes.
        const rejoined = yield* f.service.rejoinFleet();
        expect(rejoined.removedFromFleet).toBe(false);
        expect(f.read("removed/cedar.json")).toBeNull();
        expect(f.read("environments/cedar.json")).toMatchObject({
          environmentId: cedar,
          autoLink: true,
        });

        // Row 4.6 (D1): sign-out removes this Mac from the fleet.
        yield* f.service.signOut();
        expect(f.read("removed/cedar.json")).toMatchObject({ environmentId: cedar });
        expect(f.read("environments/cedar.json")).toBeNull();

        // Signing back in clears the marker automatically (row 4.5).
        yield* f.signIn;
        expect(f.read("removed/cedar.json")).toBeNull();
        expect(f.read("environments/cedar.json")).toMatchObject({ environmentId: cedar });
      }),
    ),
);

it.effect("Use automatic switches an explicit search host back to automatic (row 5.3, 5.5)", () =>
  provided(
    Effect.gen(function* () {
      const f = yield* fixture({ tunnelUrl: "https://cedar.example.com" });
      f.writeFile("environments/birch.json", {
        version: 1,
        environmentId: birch,
        label: "Birch Mac",
        platform: "darwin",
        endpoints: [{ kind: "cloudflare", url: "https://birch.example.com" }],
        updatedAt: "2026-12-08T00:00:00.000Z",
        autoLink: true,
      });
      yield* f.signIn;
      expect((yield* f.service.searchHostView).searchHost).toMatchObject({
        environmentId: birch,
        automatic: true,
      });
      // Explicit pick to cedar is preserved across syncs (row 5.5).
      const explicit = yield* f.service.setSearchHost(cedar);
      expect(explicit.environmentId).toBe(cedar);
      expect(explicit.automatic).toBeUndefined();
      yield* f.service.syncNow();
      expect((yield* f.service.searchHostView).searchHost?.environmentId).toBe(cedar);
      // "Use automatic" (setSearchHost(null)) switches back to birch (automatic).
      const auto = yield* f.service.setSearchHost(null);
      expect(auto).toMatchObject({ environmentId: birch, automatic: true });
    }),
  ),
);

it.effect(
  "keeps the pending revision across a partial listing and verifies the pinned repository before retry",
  () =>
    provided(
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.signIn;
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const stateFilePath = config.stateDir + "/queue.json";
        f.writeFile("fleet-settings.json", { version: 1, server: {} });
        const settings = yield* Settings.ServerSettingsService;
        const fleet = yield* FleetSettings.make({
          stateFilePath,
          devServerBlockedOverride: false,
          skipStartupSync: true,
          readRawPersisted: () => Effect.succeed({ status: "missing" }),
        }).pipe(Effect.provide(f.context));
        yield* fleet.syncNow();
        yield* settings.updateSettings({ branchNamePrefix: "private-edit" });
        yield* Effect.yieldNow;
        const pending = JSON.parse(yield* fs.readFileString(stateFilePath)).pendingWrites;
        expect(pending.branchNamePrefix.value).toBe("private-edit");
        const original = f.network.getMockImplementation()!;
        f.network.mockImplementation(async (url, init) =>
          String(url).includes("/1/repositories")
            ? new Response("unavailable", { status: 503 })
            : original(url, init),
        );
        yield* f.service.syncNow().pipe(Effect.flip);
        expect((yield* f.service.status()).configRepo?.repositoryId).toBe(1);
        expect((yield* fleet.syncNow()).pendingPushCount).toBe(1);
        expect(JSON.parse(yield* fs.readFileString(stateFilePath)).pendingWrites).toEqual(pending);
        f.network.mockImplementation(original);
        yield* f.service.syncNow();
        f.network.mockClear();
        expect((yield* fleet.syncNow()).pendingPushCount).toBe(0);
        expect(f.read("fleet-settings.json").server).toEqual(pending);
        expect(
          f.network.mock.calls.filter(
            ([url, init]) => String(url).endsWith("/fleet-settings.json") && !init?.method,
          ),
        ).toHaveLength(1);
        f.network.mockImplementation(async (url, init) =>
          String(url).endsWith("/repos/example/mtalk-config")
            ? Response.json({ id: 99, private: true, full_name: "example/mtalk-config" })
            : original(url, init),
        );
        f.writeFile("fleet-settings.json", {
          version: 1,
          server: {
            branchNamePrefix: {
              value: "replacement",
              updatedAt: old.savedAt,
              by: birch,
            },
          },
        });
        expect((yield* fleet.syncNow()).lastError).toContain("repository changed");
        expect((yield* settings.getSettings).branchNamePrefix).toBe("private-edit");
        f.network.mockImplementation(original);
        f.writeFile("fleet-settings.json", {
          version: 1,
          server: {
            branchNamePrefix: {
              value: "from-another-mac",
              updatedAt: "2099-01-01T00:00:00.000Z",
              by: birch,
            },
          },
        });
        yield* fleet.syncNow();
        expect((yield* settings.getSettings).branchNamePrefix).toBe("from-another-mac");
        const log = yield* fs.readFileString(config.logsDir + "/fleet.ndjson");
        expect(log).toContain('"stage":"settings-local","result":"queued"');
        expect(log).toContain('"stage":"settings-write","result":"ok"');
        expect(log).toContain('"stage":"settings-apply","result":"ok"');
        expect(log).toContain('"applied":1');
        expect(log).toContain('"stage":"discovery","result":"error"');
        expect(log).toContain('"status":503');
        expect(log).not.toMatch(
          /private-edit|from-another-mac|fake-token|Cedar|example|mtalk-config|https:|branchNamePrefix/,
        );
      }).pipe(Effect.provide(Settings.layerTest())),
    ),
);

it.effect("a removed Mac waking with pending settings cannot publish or issue a new token", () =>
  provided(
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.signIn;
      const issued = yield* f.issue;
      const power = yield* Power.make();
      const sample = yield* power.snapshot;
      const events = yield* Queue.unbounded<typeof sample>();
      const settings = yield* Settings.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      f.writeFile("fleet-settings.json", { version: 1, server: {} });
      const fleet = yield* FleetSettings.make({
        stateFilePath: config.stateDir + "/pending.json",
        devServerBlockedOverride: false,
        skipStartupSync: true,
        readRawPersisted: () => Effect.succeed({ status: "missing" }),
      }).pipe(
        Effect.provide(f.context),
        Effect.provideService(Power.HostPowerMonitor, {
          ...power,
          streamChanges: Stream.fromQueue(events),
        }),
      );
      yield* fleet.syncNow();
      yield* settings.updateSettings({ branchNamePrefix: "queued-on-sleeper" });
      yield* Effect.yieldNow;
      expect((yield* fleet.getSnapshot()).pendingPushCount).toBe(1);
      yield* Queue.offer(events, { ...sample, suspended: true });
      f.writeFile("removed/cedar.json", {
        version: 1,
        environmentId: cedar,
        removedAt: old.savedAt,
      });
      yield* Queue.offer(events, sample);
      yield* f.service.fleetChanges.pipe(
        Stream.filter((view) => view.removedFromFleet === true),
        Stream.runHead,
      );
      yield* fleet.syncNow();
      expect(f.read("fleet-settings.json").server).toEqual({});
      expect(yield* f.service.verifyFeedToken(issued.token)).toBe(false);
      expect((yield* f.service.verifyOwnerToken("fake-token")).ok).toBe(false);
      expect((yield* f.service.searchHostView).departed).toBe(true);
      expect((yield* settings.getSettings).branchNamePrefix).toBe("queued-on-sleeper");
    }).pipe(Effect.provide(Settings.layerTest())),
  ),
);

it.effect("applies removal even when routing fails and keeps it across restart", () =>
  provided(
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.signIn;
      const token = yield* f.issue;
      const original = f.network.getMockImplementation()!;
      f.network.mockImplementation(async (url, init) =>
        String(url).endsWith("/hub-routing.json")
          ? new Response("", { status: 503 })
          : original(url, init),
      );
      f.writeFile("removed/cedar.json", {
        version: 1,
        environmentId: cedar,
        removedAt: old.savedAt,
      });
      yield* f.service.syncNow().pipe(Effect.flip);
      expect(yield* f.service.verifyFeedToken(token.token)).toBe(false);
      expect((yield* f.service.status()).removedFromFleet).toBe(true);
      yield* f.stop;
      const restarted = yield* f.start();
      expect((yield* restarted.service.status()).removedFromFleet).toBe(true);
    }),
  ),
);

it.effect("coalesces refreshes, reads an unchanged directory once and fences a repo switch", () =>
  provided(
    Effect.gen(function* () {
      const f = yield* fixture();
      for (const environmentId of ["birch", "maple"]) {
        f.writeFile("environments/" + environmentId + ".json", {
          version: 1,
          environmentId,
          label: environmentId,
          endpoints: [],
        });
      }
      yield* f.signIn;
      f.network.mockClear();
      yield* Effect.all([f.service.syncNow(), f.service.syncNow()], { concurrency: 2 });
      expect(f.network.mock.calls).toHaveLength(13);
      expect(f.network.mock.calls.every(([, init]) => !init?.method)).toBe(true);
      const gate = f.hold("/hub-routing.json");
      const slow = yield* Effect.forkChild(f.service.syncNow());
      yield* gate.entered;
      yield* f.service.configure({ configRepoFullName: "example/alternate-config" });
      gate.release();
      expect((yield* Fiber.join(slow)).configRepo?.repo).toBe("alternate-config");
      expect((yield* f.service.searchHostView).environments).toEqual([]);
    }),
  ),
);

it.effect("a failing peer marker cannot mask self-removal or let a pending exchange finish", () =>
  provided(
    Effect.gen(function* () {
      const f = yield* fixture();
      f.writeFile("environments/birch.json", {
        version: 1,
        environmentId: birch,
        label: "Birch",
        endpoints: [{ kind: "cloudflare", url: "https://peer.example" }],
      });
      yield* f.signIn;
      const token = yield* f.issue;
      const original = f.network.getMockImplementation()!;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const posts: string[] = [];
      f.network.mockImplementation(async (url, init) => {
        if (String(url).includes("peer.example")) {
          if (init?.method === "POST") posts.push(String(url));
          entered.resolve();
          await release.promise;
          return Response.json({ environmentId: birch, pairingCode: "fake-code" });
        }
        if (String(url).endsWith("/removed/birch.json")) return new Response("", { status: 503 });
        return original(url, init);
      });
      const exchange = yield* Effect.forkChild(
        f.service
          .mintFeedCredential({
            targetBaseUrl: "https://peer.example",
            expectedEnvironmentId: birch,
          })
          .pipe(Effect.result),
      );
      yield* Effect.promise(() => entered.promise);
      for (const id of [cedar, birch])
        f.writeFile("removed/" + id + ".json", {
          version: 1,
          environmentId: id,
          removedAt: old.savedAt,
        });
      yield* f.service.syncNow().pipe(Effect.flip);
      release.resolve();
      expect((yield* Fiber.join(exchange))._tag).toBe("Failure");
      expect(posts).toEqual([]);
      expect(yield* f.service.verifyFeedToken(token.token)).toBe(false);
      expect((yield* f.service.status()).removedFromFleet).toBe(true);
      yield* f.service.configure({ configRepoFullName: "example/alternate-config" });
      const switched = yield* f.service.syncNow();
      expect(switched.removedFromFleet).toBe(false);
      expect(switched.environments.map((entry) => entry.environmentId)).toEqual([cedar]);
    }),
  ),
);

it.effect(
  "switching repositories fences publication while keeping rotated GitHub credentials",
  () =>
    provided(
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.signIn;
        f.secrets.set(
          FleetProfile.MTALK_GITHUB_AUTH_SECRET_NAME,
          Buffer.from(
            JSON.stringify({
              accessToken: "expiring",
              refreshToken: "once",
              expiresAtEpochMs: 1000,
            }),
          ),
        );
        const refreshes: string[] = [];
        f.onRefresh((token) => {
          refreshes.push(token);
          return { access_token: "fresh", refresh_token: "rotated", expires_in: 28800 };
        });
        const gate = f.hold("/login/oauth/access_token");
        const refresh = yield* Effect.forkChild(f.service.syncNow());
        yield* gate.entered;
        yield* f.service.configure({ configRepoFullName: "example/alternate-config" });
        gate.release();
        yield* Fiber.join(refresh);
        expect((yield* f.service.syncNow()).configRepo?.repositoryId).toBe(2);
        expect(refreshes).toEqual(["once"]);
        expect((yield* f.service.getFleetSettingsContext!()).accessToken).toBe("fresh");
      }),
    ),
);

it.effect("retries failed unlinks after both Macs disappear from the directory", () =>
  provided(
    Effect.gen(function* () {
      const f = yield* fixture({ failFirstUnlink: true });
      f.writeFile("environments/birch.json", {
        version: 1,
        environmentId: birch,
        label: "Birch",
        endpoints: [],
      });
      yield* f.signIn;
      for (const environmentId of [birch, cedar]) {
        f.writeFile("removed/" + environmentId + ".json", {
          version: 1,
          environmentId,
          removedAt: old.savedAt,
        });
      }
      yield* f.service.syncNow();
      expect(f.unlinkedPeers).toEqual([birch]);
      yield* f.service.syncNow();
      expect(f.unlinkedPeers).toEqual([birch, birch]);
      yield* f.service.syncNow();
      expect(f.unlinkedPeers).toEqual([birch, birch]);
    }),
  ),
);

it.effect("a cancelled credential request still stores the rotated GitHub token", () =>
  provided(
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.signIn;
      f.secrets.set(
        FleetProfile.MTALK_GITHUB_AUTH_SECRET_NAME,
        Buffer.from(
          JSON.stringify({
            accessToken: "expiring",
            refreshToken: "once",
            expiresAtEpochMs: 1000,
          }),
        ),
      );
      const refreshes: string[] = [];
      f.onRefresh((token) => {
        refreshes.push(token);
        return { access_token: "fresh", refresh_token: "rotated", expires_in: 28800 };
      });
      const gate = f.hold("/login/oauth/access_token");
      const request = yield* Effect.forkChild(f.service.getFleetSettingsContext!());
      yield* gate.entered;
      yield* Fiber.interrupt(request);
      gate.release();
      expect((yield* f.service.getFleetSettingsContext!()).accessToken).toBe("fresh");
      expect(refreshes).toEqual(["once"]);
    }),
  ),
);
