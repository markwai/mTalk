import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { UsageLimitSourceId, type HubAccountsCommand } from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ServerSettings from "../serverSettings.ts";
import { makeCliproxyApi } from "./cliproxyApi.ts";
import { makeHubAccounts, validateHubCallback } from "./HubAccounts.ts";

const sourceId = UsageLimitSourceId.make("hub");
const aliasId = UsageLimitSourceId.make("alias");
const credential = {
  id: "one.json",
  name: "one.json",
  auth_index: "idx",
  provider: "claude",
  source: "file",
  email: "one@example.com",
  disabled: true,
  updated_at: "2026-01-01T00:00:00Z",
};
function fixture(
  options: {
    cancelSaving?: boolean;
    adopted?: boolean;
    version?: string;
    cancelRefused?: boolean;
    callbackWait?: boolean;
    fileStatus?: number;
    v8?: boolean;
    models?: readonly { readonly id: string }[];
  } = {},
) {
  let accounts: (typeof credential & {
    id_token?: { chatgpt_account_id: string };
    cooldowns?: unknown;
    runtime_only?: boolean;
  })[] = [credential];
  let hubDown = false;
  let filesDown = false;
  let status: Record<string, unknown> = { status: "wait" };
  const calls: { method: string; path: string; body: unknown }[] = [];
  let changes = 0;
  let capabilityUpdates = 0;
  let lastCapabilityPayload: ReadonlyMap<string, unknown> | undefined;
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      if (hubDown) return HttpClientResponse.fromWeb(request, new Response(null, { status: 503 }));
      const path = new URL(request.url).pathname;
      const body: unknown =
        request.body._tag === "Uint8Array"
          ? JSON.parse(new TextDecoder().decode(request.body.body))
          : undefined;
      calls.push({ method: request.method, path, body });
      let response: unknown = { status: "ok" };
      if (path.endsWith("/credentials") || path.endsWith("/auth-files")) {
        if (filesDown)
          return HttpClientResponse.fromWeb(request, Response.json({}, { status: 503 }));
        if ((options.v8 === false && path.includes("/v8/")) || options.fileStatus)
          return HttpClientResponse.fromWeb(
            request,
            Response.json(
              {},
              {
                status: options.fileStatus ?? 404,
                headers: { "X-CPA-VERSION": options.version ?? "8.0.61" },
              },
            ),
          );
        response = { files: accounts };
      } else if (path.endsWith("/oauth/auth-url") || path.endsWith("-auth-url"))
        response = {
          status: "ok",
          state: "secret-state",
          url: "https://claude.ai/oauth/authorize?state=secret-state",
        };
      else if (path.endsWith("/oauth/status") || path.endsWith("/get-auth-status"))
        response = status;
      else if (path.endsWith("/oauth/session") || path.endsWith("/oauth-session")) {
        if (options.cancelRefused)
          return HttpClientResponse.fromWeb(request, Response.json({}, { status: 400 }));
        response = { status: "ok", cancelled: !options.cancelSaving };
        if (!options.cancelSaving) status = { status: "error", error: "unknown or expired state" };
      } else if (path.endsWith("/oauth/callback") || path.endsWith("/oauth-callback")) {
        if (options.callbackWait)
          return HttpClientResponse.fromWeb(request, Response.json({ status: "ok" }));
        accounts = [{ ...credential, disabled: false, updated_at: "2026-02-01T00:00:00Z" }];
        status = {
          status: "ok",
          auth_id: credential.id,
          saved: true,
          adopted: options.adopted ?? true,
          adoption_error: "token=DO_NOT_SHOW",
        };
      } else if (path.endsWith("/credentials/status"))
        accounts = accounts.map((account) => ({ ...account, disabled: true }));
      else if (path.endsWith("/auth-files/models") && options.models)
        response = { models: options.models };
      return HttpClientResponse.fromWeb(
        request,
        Response.json(response, { headers: { "X-CPA-VERSION": options.version ?? "8.0.61" } }),
      );
    }),
  );
  const layers = [
    NodeCrypto.layer,
    Layer.succeed(HttpClient.HttpClient, http),
    ServerSettings.layerTest({
      usageLimitSources: {
        [aliasId]: {
          kind: "cliproxy",
          url: "http://hub.test:9999/management.html?tab=accounts",
          managementKey: "fake",
          enabled: true,
        },
        [sourceId]: {
          kind: "cliproxy",
          url: "http://hub.test:9999",
          managementKey: "fake",
          enabled: true,
        },
      },
    }),
    Layer.succeed(SecretResolver.SecretResolver, {
      label: (id) => Effect.succeed(id),
      read: (refs) => Effect.succeed(refs.map(() => undefined)),
      invalidate: () => Effect.void,
    }),
  ] as const;
  const service = Effect.gen(function* () {
    const lock = yield* Semaphore.make(1);
    const changed = yield* Deferred.make<void>();
    const api = yield* makeCliproxyApi;
    const hub = yield* makeHubAccounts({
      api,
      lock,
      readManagementKey: (config) =>
        Effect.succeed(typeof config.managementKey === "string" ? config.managementKey : ""),
      changed: () =>
        Effect.sync(() => {
          changes += 1;
        }).pipe(Effect.andThen(Deferred.succeed(changed, undefined)), Effect.asVoid),
      capabilitiesUpdated: (_id, _config, map) =>
        Effect.sync(() => {
          capabilityUpdates += 1;
          lastCapabilityPayload = map;
        }),
    });
    return { hub, changed, api };
  });
  return {
    layers: Layer.mergeAll(...layers),
    service,
    calls,
    get changes() {
      return changes;
    },
    get capabilityUpdates() {
      return capabilityUpdates;
    },
    get lastCapabilityPayload() {
      return lastCapabilityPayload;
    },
    setFilesDown: (value: boolean) => {
      filesDown = value;
    },
    setStatus: (value: Record<string, unknown>) => {
      status = value;
    },
    setAccounts: (value: typeof accounts) => {
      accounts = value;
    },
    setHubDown: (value: boolean) => {
      hubDown = value;
    },
  };
}

it.effect(
  "resumes a sign-in across callers, protects the provider slot, validates paste and keeps a recovered account off",
  () => {
    const f = fixture();
    return Effect.gen(function* () {
      const { hub } = yield* f.service;
      const view = yield* hub.list({ sourceId });
      const source = { sourceId, hubRevision: view.hubRevision };
      const started = yield* hub.command({
        ...source,
        action: "start",
        provider: "claude",
        target: view.accounts[0]!,
      });
      const session = started.snapshot.pending[0]!;
      expect(session.url).toMatch(/^https:/);
      expect((yield* hub.list({ sourceId })).pending[0]).toMatchObject({
        id: session.id,
        url: undefined,
      });
      const second = yield* hub
        .command({ ...source, action: "start", provider: "claude" })
        .pipe(Effect.flip);
      expect(second.message).toContain("already waiting");
      const bad = yield* hub
        .command({
          ...source,
          action: "callback",
          sessionId: session.id,
          redirectUrl: "http://localhost:54545/callback?state=wrong&code=secret",
        })
        .pipe(Effect.flip);
      expect(bad.message).toContain("another sign-in");
      expect((yield* hub.list({ sourceId })).pending).toHaveLength(1);
      const done = yield* hub.command({
        ...source,
        action: "callback",
        sessionId: session.id,
        redirectUrl: "http://localhost:54545/callback?state=secret-state&code=secret",
      });
      expect(done.message).toContain(
        "was already on this hub; its sign-in was refreshed. It stays off.",
      );
      expect(done.snapshot.accounts[0]?.disabled).toBe(true);
      expect(done.snapshot.pending).toEqual([]);
      expect(f.changes).toBe(1);
      expect(f.calls.filter((call) => call.path.endsWith("/credentials/status"))).toHaveLength(1);
      f.setAccounts([]);
      expect((yield* hub.list({ sourceId })).accounts).toEqual([]);
      const adding = yield* hub.command({ ...source, action: "start", provider: "claude" });
      f.setAccounts([
        { ...credential, id: "different.json", name: "different.json", disabled: false },
      ]);
      f.setStatus({ status: "ok" });
      const added = yield* hub.command({
        ...source,
        action: "status",
        sessionId: adding.snapshot.pending[0]!.id,
      });
      expect(added.message).toBe("Added one@example.com");
      const restarting = yield* hub.command({ ...source, action: "start", provider: "claude" });
      f.setStatus({ status: "error", error: "unknown or expired state" });
      const restarted = yield* hub.command({
        ...source,
        action: "status",
        sessionId: restarting.snapshot.pending[0]!.id,
      });
      expect(restarted.message).toBe("The hub restarted; start again.");
      expect((yield* hub.list({ sourceId })).notice).toBe(restarted.message);
    }).pipe(Effect.provide(f.layers));
  },
);

it.effect("reports a save that won a cancel race and never exposes adoption error payloads", () => {
  const f = fixture({ cancelSaving: true, adopted: false });
  return Effect.gen(function* () {
    const { hub } = yield* f.service;
    const view = yield* hub.list({ sourceId });
    const source = { sourceId, hubRevision: view.hubRevision };
    const started = yield* hub.command({ ...source, action: "start", provider: "claude" });
    const sessionId = started.snapshot.pending[0]!.id;
    const cancelling = yield* hub.command({ ...source, action: "cancel", sessionId });
    expect(cancelling.snapshot.pending).toHaveLength(1);
    f.setAccounts([{ ...credential, id: "new.json", name: "new.json" }]);
    f.setStatus({
      status: "ok",
      saved: true,
      adopted: false,
      auth_id: "new.json",
      adoption_error: "secret-token",
    });
    const done = yield* hub.command({ ...source, action: "status", sessionId });
    expect(done.message).toBe("Saved, but the hub could not load it.");
    expect(JSON.stringify(done)).not.toContain("secret-token");
    expect(done.snapshot.pending).toHaveLength(0);
  }).pipe(Effect.provide(f.layers));
});

it.effect.each(["fleet", "recovery", "claude"] as const)(
  "only links a new Codex session to a fleet row across list and status (%s)",
  (mode) => {
    const f = fixture();
    return Effect.gen(function* () {
      const { hub } = yield* f.service;
      const provider = mode === "claude" ? "claude" : "codex";
      f.setAccounts([{ ...credential, provider }]);
      const view = yield* hub.list({ sourceId });
      const source = { sourceId, hubRevision: view.hubRevision };
      const fleetRef = "a".repeat(64);
      const started = yield* hub.command({
        ...source,
        action: "start",
        provider,
        fleetRef,
        ...(mode === "recovery" ? { target: view.accounts[0]! } : {}),
      });
      const session = started.snapshot.pending[0]!;
      const listed = (yield* hub.list({ sourceId })).pending[0]!;
      const resumed = (yield* hub.command({ ...source, action: "status", sessionId: session.id }))
        .snapshot.pending[0]!;
      for (const item of [session, listed, resumed]) {
        expect(item.fleetRef).toBe(mode === "fleet" ? fleetRef : undefined);
        expect(item.id).toBe(session.id);
      }
      expect(listed.url).toBeUndefined();
      expect(resumed.url).toMatch(/^https:/);
    }).pipe(Effect.provide(f.layers));
  },
);

it.effect.each(["claude", "codex"] as const)(
  "expires a waiting %s session with no client connected and allows retry",
  (provider) => {
    const f = fixture();
    return Effect.gen(function* () {
      const { hub, changed } = yield* f.service;
      const view = yield* hub.list({ sourceId });
      const source = { sourceId, hubRevision: view.hubRevision };
      const started = yield* hub.command({ ...source, action: "start", provider });
      yield* TestClock.adjust("5 minutes");
      yield* TestClock.adjust("2 seconds");
      yield* Deferred.await(changed);
      const done = yield* hub.command({
        ...source,
        action: "status",
        sessionId: started.snapshot.pending[0]!.id,
      });
      expect(done.message).toBe("The sign-in timed out; start again.");
      expect(done.snapshot.pending).toHaveLength(0);
      expect(f.calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
      const retry = yield* hub.command({ ...source, action: "start", provider });
      expect(retry.snapshot.pending).toHaveLength(1);
      expect(retry.snapshot.pending[0]!.id).not.toBe(started.snapshot.pending[0]!.id);
    }).pipe(Effect.provide(f.layers));
  },
);

it.effect("keeps a sign-in waiting while its hub restarts, then says to start again", () => {
  const f = fixture();
  return Effect.gen(function* () {
    const { hub, changed } = yield* f.service;
    const view = yield* hub.list({ sourceId });
    const source = { sourceId, hubRevision: view.hubRevision };
    yield* hub.command({ ...source, action: "start", provider: "claude" });
    f.setHubDown(true);
    yield* TestClock.adjust("2 seconds");
    f.setHubDown(false);
    expect((yield* hub.list({ sourceId })).pending).toHaveLength(1);
    f.setStatus({ status: "error", error: "unknown or expired state" });
    yield* TestClock.adjust("2 seconds");
    yield* Deferred.await(changed);
    const after = yield* hub.list({ sourceId });
    expect(after.pending).toHaveLength(0);
    expect(after.notice).toBe("The hub restarted; start again.");
  }).pipe(Effect.provide(f.layers));
});

it.effect("refuses stale credentials and a source moved after opening", () => {
  const f = fixture();
  return Effect.gen(function* () {
    const { hub } = yield* f.service;
    const view = yield* hub.list({ sourceId });
    const source = { sourceId, hubRevision: view.hubRevision };
    const input: HubAccountsCommand = {
      ...source,
      action: "remove",
      accountId: view.accounts[0]!.id,
      revision: view.accounts[0]!.revision,
    };
    f.setAccounts([{ ...credential, email: "replacement@example.com" }]);
    expect((yield* hub.command(input).pipe(Effect.flip)).message).toContain("That account changed");
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({
      usageLimitSources: {
        [sourceId]: {
          kind: "cliproxy",
          url: "http://other.test:9999",
          managementKey: "fake",
          enabled: true,
        },
      },
    });
    expect((yield* hub.command(input).pipe(Effect.flip)).message).toContain("That account changed");
    expect(f.calls.every((call) => call.method === "GET")).toBe(true);
  }).pipe(Effect.provide(f.layers));
});

it.effect("shows entries set in hub config without letting the app change them", () => {
  const f = fixture();
  return Effect.gen(function* () {
    f.setAccounts([
      { ...credential, id: "claude-config-key", name: "claude-config-key", source: "config" },
    ]);
    const { hub } = yield* f.service;
    const view = yield* hub.list({ sourceId });
    expect(view.accounts[0]?.configurable).toBe(false);
    const refused = yield* hub
      .command({
        sourceId,
        hubRevision: view.hubRevision,
        action: "setDisabled",
        disabled: false,
        accountId: view.accounts[0]!.id,
        revision: view.accounts[0]!.revision,
      })
      .pipe(Effect.flip);
    expect(refused.message).toContain("That account changed");
    expect(f.calls.every((call) => call.method === "GET")).toBe(true);
  }).pipe(Effect.provide(f.layers));
});

it("rejects malformed, ambiguous, foreign and denied callback addresses without exposing the code", () => {
  for (const address of [
    "not a url",
    "file:///callback?state=s&code=c",
    "http://localhost/?state=s&state=s&code=c",
    "http://localhost/?state=other&code=c",
    "http://localhost/?state=s&error=access_denied",
    "http://localhost/?state=s&code=c&code=d",
  ])
    expect(validateHubCallback(address, "s")).toBeTypeOf("string");
  expect(validateHubCallback("http://localhost:1455/auth/callback?state=s&code=c", "s")).toBeNull();
});

it.effect(
  "allows traffic-only credential changes but blocks removal and toggling during targeted sign-in",
  () => {
    const f = fixture();
    return Effect.gen(function* () {
      const { hub } = yield* f.service;
      const view = yield* hub.list({ sourceId });
      const source = { sourceId, hubRevision: view.hubRevision };
      const account = view.accounts[0]!;
      const alias = {
        sourceId: aliasId,
        hubRevision: (yield* hub.list({ sourceId: aliasId })).hubRevision,
      };
      f.setAccounts([
        {
          ...credential,
          updated_at: "2026-12-08T00:00:00Z",
          cooldowns: [{ retry_at: "2099-01-01T00:00:00Z" }],
        },
      ]);
      yield* hub.command({
        ...source,
        action: "setDisabled",
        accountId: account.id,
        revision: account.revision,
        disabled: true,
      });
      yield* hub.command({ ...source, action: "start", provider: "claude", target: account });
      for (const command of [
        { action: "remove" } as const,
        { action: "setDisabled", disabled: false } as const,
      ]) {
        expect(
          (yield* hub
            .command({ ...alias, ...command, accountId: account.id, revision: account.revision })
            .pipe(Effect.flip)).message,
        ).toBe("Cancel the waiting sign-in for this account first.");
      }
      expect(f.calls.filter((call) => call.method === "DELETE")).toHaveLength(0);
    }).pipe(Effect.provide(f.layers));
  },
);

it.effect.each(["8.0.40", "8.0.47", "dev", "unknown"])(
  "uses v0 Add and refuses targeted recovery on hub %s",
  (version) => {
    const f = fixture({ version, v8: version !== "8.0.40" });
    return Effect.gen(function* () {
      const { hub } = yield* f.service;
      const view = yield* hub.list({ sourceId });
      const source = { sourceId, hubRevision: view.hubRevision };
      expect(view.targetedRecovery).toBe(false);
      yield* hub
        .command({ ...source, action: "start", provider: "claude", target: view.accounts[0]! })
        .pipe(Effect.flip);
      const started = yield* hub.command({ ...source, action: "start", provider: "claude" });
      expect(
        f.calls.some(
          (call) => call.path === "/v0/management/anthropic-auth-url" && call.method === "GET",
        ),
      ).toBe(true);
      const result = yield* hub.command({
        ...source,
        action: "cancel",
        sessionId: started.snapshot.pending[0]!.id,
      });
      expect(result.message).toBe("Sign-in cancelled.");
      expect(f.calls.some((call) => call.path === "/v0/management/oauth-session")).toBe(true);
      expect(f.calls.some((call) => call.path === "/v8/management/oauth/auth-url")).toBe(false);
    }).pipe(Effect.provide(f.layers));
  },
);

it.effect(
  "never infers a save from busy hub traffic or another provider, and matches explicit ids exactly",
  () => {
    const f = fixture();
    return Effect.gen(function* () {
      const { hub } = yield* f.service;
      const view = yield* hub.list({ sourceId });
      const source = { sourceId, hubRevision: view.hubRevision };
      let started = yield* hub.command({ ...source, action: "start", provider: "claude" });
      f.setAccounts([{ ...credential, updated_at: "2026-12-08T00:00:00Z" }]);
      expect(
        (yield* hub.command({
          ...source,
          action: "cancel",
          sessionId: started.snapshot.pending[0]!.id,
        })).message,
      ).toBe("Sign-in cancelled.");
      f.setStatus({ status: "wait" });
      started = yield* hub.command({ ...source, action: "start", provider: "claude" });
      f.setAccounts([
        credential,
        { ...credential, provider: "codex", id: "codex.json", name: "codex.json" },
      ]);
      f.setStatus({ status: "ok" });
      expect(
        (yield* hub.command({
          ...source,
          action: "status",
          sessionId: started.snapshot.pending[0]!.id,
        })).message,
      ).toBe("Sign-in completed; an account already on this hub was refreshed.");
      f.setStatus({ status: "wait" });
      started = yield* hub.command({ ...source, action: "start", provider: "claude" });
      f.setAccounts([credential, { ...credential, id: "new.json", name: "new.json" }]);
      f.setStatus({ status: "ok", auth_id: "missing.json" });
      expect(
        (yield* hub.command({
          ...source,
          action: "status",
          sessionId: started.snapshot.pending[0]!.id,
        })).message,
      ).not.toContain("Added");
      f.setStatus({ status: "wait" });
      started = yield* hub.command({ ...source, action: "start", provider: "claude" });
      f.setStatus({ status: "error", saved: true, auth_id: credential.id, error: "Bad request" });
      expect(
        (yield* hub.command({
          ...source,
          action: "status",
          sessionId: started.snapshot.pending[0]!.id,
        })).message,
      ).toContain("was already on this hub");
    }).pipe(Effect.provide(f.layers));
  },
);

it.effect("reports hub timeout before attempting a refused cancel", () => {
  const f = fixture({ cancelRefused: true });
  return Effect.gen(function* () {
    const { hub } = yield* f.service;
    const view = yield* hub.list({ sourceId });
    const source = { sourceId, hubRevision: view.hubRevision };
    const started = yield* hub.command({ ...source, action: "start", provider: "claude" });
    f.setStatus({ status: "error", error: "Timeout waiting for OAuth callback" });
    const done = yield* hub.command({
      ...source,
      action: "cancel",
      sessionId: started.snapshot.pending[0]!.id,
    });
    expect(done.message).toBe("The sign-in timed out; start again.");
    expect(done.snapshot.pending).toEqual([]);
  }).pipe(Effect.provide(f.layers));
});

it.effect.each(["unreachable", "moved", "removed"] as const)(
  "cancels locally when a hub is %s and releases the provider slot",
  (failure) => {
    const f = fixture();
    return Effect.gen(function* () {
      const { hub } = yield* f.service;
      const view = yield* hub.list({ sourceId });
      const source = { sourceId, hubRevision: view.hubRevision };
      const started = yield* hub.command({ ...source, action: "start", provider: "claude" });
      if (failure === "unreachable") f.setHubDown(true);
      else {
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* settings.updateSettings({
          usageLimitSources:
            failure === "removed"
              ? { [sourceId]: null }
              : {
                  [sourceId]: {
                    kind: "cliproxy",
                    url: "http://other.test:9999",
                    managementKey: "fake",
                    enabled: true,
                  },
                },
        });
      }
      const done = yield* hub.command({
        ...source,
        action: "cancel",
        sessionId: started.snapshot.pending[0]!.id,
      });
      expect(done.message).toBe("Cancelled in mTalk; the hub's own sign-in will time out.");
      expect(done.snapshot.pending).toEqual([]);
      expect(f.calls.some((call) => call.method === "DELETE")).toBe(false);
    }).pipe(Effect.provide(f.layers));
  },
);

it.effect("returns a normal fresh snapshot for an unknown session", () => {
  const f = fixture();
  return Effect.gen(function* () {
    const { hub } = yield* f.service;
    const view = yield* hub.list({ sourceId });
    f.setAccounts([]);
    const done = yield* hub.command({
      sourceId,
      hubRevision: view.hubRevision,
      action: "status",
      sessionId: "gone",
    });
    expect(done.snapshot.accounts).toEqual([]);
    expect(done.snapshot.pending).toEqual([]);
    expect(done.message).toBeUndefined();
  }).pipe(Effect.provide(f.layers));
});

it.effect("distinguishes same-email accounts, all-provider cooldowns and read-only reasons", () => {
  const f = fixture();
  return Effect.gen(function* () {
    f.setAccounts([
      { ...credential, id: "a", id_token: { chatgpt_account_id: "workspace-a" } },
      { ...credential, id: "b", name: "claude-deadbeef-one@example.com.json" },
      {
        ...credential,
        id: "c",
        provider: "xai",
        cooldowns: [{ retry_at: "2099-01-01T00:00:00Z" }],
      },
      {
        ...credential,
        id: "d",
        provider: "xai",
        cooldowns: [{ retry_at: "1969-01-01T00:00:00Z" }],
        source: "config",
      },
      { ...credential, id: "e", provider: "plugin", runtime_only: true },
      { ...credential, id: "empty-a", email: "" },
      { ...credential, id: "empty-b", email: "" },
      { ...credential, id: "invalid-hash", name: "claude-notahex-one@example.com.json" },
    ]);
    const { hub } = yield* f.service;
    const view = yield* hub.list({ sourceId });
    expect(view.accounts.map((account) => account.tag)).toEqual([
      "workspac",
      "deadbeef",
      "c",
      "d",
      undefined,
      undefined,
      undefined,
      "invalid-hash",
    ]);
    expect(view.accounts[2]?.cooldownUntil).toBe("2099-01-01T00:00:00.000Z");
    expect(view.accounts[3]?.cooldownUntil).toBeUndefined();
    expect(view.accounts[3]?.readOnly).toBe("config");
    expect(view.accounts[4]?.readOnly).toBe("unsupported");
  }).pipe(Effect.provide(f.layers));
});

it.effect(
  "refuses mismatched recovery providers, changed targets and moved callback sources without sending a code",
  () => {
    const f = fixture();
    return Effect.gen(function* () {
      const { hub } = yield* f.service;
      const view = yield* hub.list({ sourceId });
      const source = { sourceId, hubRevision: view.hubRevision };
      yield* hub
        .command({ ...source, action: "start", provider: "codex", target: view.accounts[0]! })
        .pipe(Effect.flip);
      const started = yield* hub.command({
        ...source,
        action: "start",
        provider: "claude",
        target: view.accounts[0]!,
      });
      expect(f.calls.find((call) => call.path.endsWith("/oauth/auth-url"))).toMatchObject({
        method: "POST",
        body: { name: credential.name },
      });
      const callback = {
        ...source,
        action: "callback" as const,
        sessionId: started.snapshot.pending[0]!.id,
        redirectUrl: "http://localhost:54545/?state=secret-state&code=never-send",
      };
      f.setAccounts([{ ...credential, email: "changed@example.com" }]);
      yield* hub.command(callback).pipe(Effect.flip);
      f.setAccounts([credential]);
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({
        usageLimitSources: {
          [sourceId]: {
            kind: "cliproxy",
            url: "http://other.test:9999",
            managementKey: "fake",
            enabled: true,
          },
        },
      });
      yield* hub.command(callback).pipe(Effect.flip);
      expect(f.calls.some((call) => call.path.endsWith("/callback"))).toBe(false);
      expect(JSON.stringify(f.calls)).not.toContain("never-send");
    }).pipe(Effect.provide(f.layers));
  },
);

it.effect(
  "never submits a code to a cancelling session and explains an accepted callback still waiting",
  () => {
    const f = fixture({ cancelSaving: true, callbackWait: true });
    return Effect.gen(function* () {
      const { hub } = yield* f.service;
      const view = yield* hub.list({ sourceId });
      const source = { sourceId, hubRevision: view.hubRevision };
      const started = yield* hub.command({ ...source, action: "start", provider: "claude" });
      const sessionId = started.snapshot.pending[0]!.id;
      const callback = {
        ...source,
        action: "callback" as const,
        sessionId,
        redirectUrl: "http://localhost:54545/?state=secret-state&code=secret",
      };
      expect((yield* hub.command(callback)).message).toBe("Finishing sign-in…");
      const callbacks = f.calls.filter((call) => call.path.endsWith("/oauth-callback")).length;
      yield* hub.command({ ...source, action: "cancel", sessionId });
      yield* hub.command(callback);
      expect(f.calls.filter((call) => call.path.endsWith("/oauth-callback"))).toHaveLength(
        callbacks,
      );
    }).pipe(Effect.provide(f.layers));
  },
);

it.effect("shares refused-key state with the usage reader", () => {
  const f = fixture({ fileStatus: 401 });
  return Effect.gen(function* () {
    const { hub, api } = yield* f.service;
    yield* api
      .readAccounts({ url: "http://hub.test:9999", managementKey: "fake" })
      .pipe(Effect.flip);
    yield* hub.list({ sourceId }).pipe(Effect.flip);
    expect(f.calls).toHaveLength(1);
  }).pipe(Effect.provide(f.layers));
});

it.effect(
  "keeps a locally dropped recovery target protected for six minutes from sign-in across sources",
  () => {
    const f = fixture();
    return Effect.gen(function* () {
      const { hub } = yield* f.service;
      const view = yield* hub.list({ sourceId });
      const alias = yield* hub.list({ sourceId: aliasId });
      const source = { sourceId, hubRevision: view.hubRevision };
      const started = yield* hub.command({
        ...source,
        action: "start",
        provider: "claude",
        target: view.accounts[0]!,
      });
      f.setHubDown(true);
      const cancelled = yield* hub.command({
        ...source,
        action: "cancel",
        sessionId: started.snapshot.pending[0]!.id,
      });
      expect(cancelled.message).toBe("Cancelled in mTalk; the hub's own sign-in will time out.");
      expect(cancelled.snapshot.pending).toEqual([]);
      f.setHubDown(false);
      const account = alias.accounts[0]!;
      const input = {
        sourceId: aliasId,
        hubRevision: alias.hubRevision,
        accountId: account.id,
        revision: account.revision,
      };
      for (const action of [
        { action: "remove" } as const,
        { action: "setDisabled", disabled: true } as const,
      ])
        expect((yield* hub.command({ ...input, ...action }).pipe(Effect.flip)).message).toContain(
          "Wait for the cancelled sign-in for this account to time out (about 6 min).",
        );
      expect(f.calls.filter((call) => call.method === "DELETE")).toHaveLength(0);
      for (const advance of ["296 seconds", "34 seconds"] as const) {
        yield* TestClock.adjust(advance);
        const error = yield* hub.command({ ...input, action: "remove" }).pipe(Effect.flip);
        expect(error.message).toBe(
          `Wait for the cancelled sign-in for this account to time out (about ${advance === "296 seconds" ? 2 : 1} min).`,
        );
      }
      expect(f.calls.filter((call) => call.method === "DELETE")).toHaveLength(0);
      yield* TestClock.adjust("31 seconds");
      yield* hub.command({ ...input, action: "remove" });
      expect(f.calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
    }).pipe(Effect.provide(f.layers));
  },
);

it.effect(
  "surfaces finish failures after the hub answered a cancel without dropping the session",
  () => {
    const f = fixture();
    return Effect.gen(function* () {
      const { hub } = yield* f.service;
      const view = yield* hub.list({ sourceId });
      const source = { sourceId, hubRevision: view.hubRevision };
      const started = yield* hub.command({ ...source, action: "start", provider: "claude" });
      f.setFilesDown(true);
      const failed = yield* hub
        .command({ ...source, action: "cancel", sessionId: started.snapshot.pending[0]!.id })
        .pipe(Effect.flip);
      expect(failed.message).not.toContain("Cancelled in mTalk");
      f.setFilesDown(false);
      expect((yield* hub.list({ sourceId })).pending).toHaveLength(1);
    }).pipe(Effect.provide(f.layers));
  },
);

it.effect("does not say finishing when a cancelling session ignores a pasted callback", () => {
  const f = fixture({ cancelSaving: true, callbackWait: true });
  return Effect.gen(function* () {
    const { hub } = yield* f.service;
    const view = yield* hub.list({ sourceId });
    const source = { sourceId, hubRevision: view.hubRevision };
    const started = yield* hub.command({ ...source, action: "start", provider: "claude" });
    const sessionId = started.snapshot.pending[0]!.id;
    yield* hub.command({ ...source, action: "cancel", sessionId });
    const done = yield* hub.command({
      ...source,
      action: "callback",
      sessionId,
      redirectUrl: "http://localhost:54545/callback?state=secret-state&code=secret",
    });
    expect(done.message).toBeUndefined();
    expect(f.calls.some((call) => call.path.endsWith("/oauth-callback"))).toBe(false);
  }).pipe(Effect.provide(f.layers));
});

it.effect.each(["8.0.48", "v8.0.61"])(
  "allows targeted recovery at a supported hub version %s",
  (version) => {
    const f = fixture({ version });
    return Effect.gen(function* () {
      const { hub } = yield* f.service;
      const view = yield* hub.list({ sourceId });
      expect(view.targetedRecovery).toBe(true);
      yield* hub.command({
        sourceId,
        hubRevision: view.hubRevision,
        action: "start",
        provider: "claude",
        target: view.accounts[0]!,
      });
      expect(f.calls.some((call) => call.path === "/v8/management/oauth/auth-url")).toBe(true);
    }).pipe(Effect.provide(f.layers));
  },
);

it.effect.each([
  { v8: true, path: "/v8/management/routing/cooldown/reset" },
  { v8: false, path: "/v0/management/reset-quota" },
])(
  "clears a cooldown with the account's auth index and refreshes usage (v8: $v8)",
  ({ v8, path }) => {
    const f = fixture({ v8 });
    return Effect.gen(function* () {
      const { hub } = yield* f.service;
      const view = yield* hub.list({ sourceId });
      yield* hub.command({
        sourceId,
        hubRevision: view.hubRevision,
        action: "clearCooldown",
        accountId: view.accounts[0]!.id,
        revision: view.accounts[0]!.revision,
      });
      expect(f.calls.filter((call) => call.method === "POST")).toEqual([
        { method: "POST", path, body: { auth_index: "idx" } },
      ]);
      expect(f.changes).toBe(1);
    }).pipe(Effect.provide(f.layers));
  },
);

it.effect(
  "probes capabilities via capabilitiesUpdated with identity metadata, honors provider scope, and skips routing writes",
  () => {
    const f = fixture({ models: [{ id: "claude-fable-5-2" }] });
    return Effect.gen(function* () {
      const { hub } = yield* f.service;
      f.setAccounts([{ ...credential, disabled: false }]);
      const view = yield* hub.list({ sourceId });

      // Provider-scoped probe for codex skips the claude account.
      const scoped = yield* hub.command({
        sourceId,
        hubRevision: view.hubRevision,
        action: "probeCapabilities",
        provider: "codex",
      });
      expect(scoped.probeSummary).toEqual({ checked: 0, failed: 0 });
      expect(f.capabilityUpdates).toBe(0);

      // Matching provider probe succeeds and passes identity metadata to capabilitiesUpdated.
      const res = yield* hub.command({
        sourceId,
        hubRevision: view.hubRevision,
        action: "probeCapabilities",
        provider: "claude",
      });
      expect(res.probeSummary).toEqual({ checked: 1, failed: 0 });
      expect(f.changes).toBe(0);
      expect(f.capabilityUpdates).toBe(1);
      expect(f.lastCapabilityPayload?.get(credential.id)).toMatchObject({
        driver: "claudeAgent",
        email: credential.email,
        capabilities: { models: ["claude-fable-5-2"] },
      });
    }).pipe(Effect.provide(f.layers));
  },
);
