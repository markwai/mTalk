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
import { makeHubAccounts, validateHubCallback } from "./HubAccounts.ts";

const sourceId = UsageLimitSourceId.make("hub");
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
function fixture(options: { cancelSaving?: boolean; adopted?: boolean } = {}) {
  let accounts = [credential];
  let hubDown = false;
  let status: Record<string, unknown> = { status: "wait" };
  const calls: { method: string; path: string; body: unknown }[] = [];
  let changes = 0;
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
      if (path.endsWith("/credentials")) response = { files: accounts };
      else if (path.endsWith("/oauth/auth-url"))
        response = {
          status: "ok",
          state: "secret-state",
          url: "https://claude.ai/oauth/authorize?state=secret-state",
        };
      else if (path.endsWith("/oauth/status")) response = status;
      else if (path.endsWith("/oauth/session")) {
        response = { status: "ok", cancelled: !options.cancelSaving };
        if (!options.cancelSaving) status = { status: "error", error: "unknown or expired state" };
      } else if (path.endsWith("/oauth/callback")) {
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
      return HttpClientResponse.fromWeb(request, Response.json(response));
    }),
  );
  const layers = [
    NodeCrypto.layer,
    Layer.succeed(HttpClient.HttpClient, http),
    ServerSettings.layerTest({
      usageLimitSources: {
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
    const hub = yield* makeHubAccounts({
      lock,
      changed: () =>
        Effect.sync(() => {
          changes += 1;
        }).pipe(Effect.andThen(Deferred.succeed(changed, undefined)), Effect.asVoid),
    });
    return { hub, changed };
  });
  return {
    layers: Layer.mergeAll(...layers),
    service,
    calls,
    get changes() {
      return changes;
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

it.effect("expires waiting sessions on the Mac even with no client connected", () => {
  const f = fixture();
  return Effect.gen(function* () {
    const { hub, changed } = yield* f.service;
    const view = yield* hub.list({ sourceId });
    const source = { sourceId, hubRevision: view.hubRevision };
    const started = yield* hub.command({ ...source, action: "start", provider: "claude" });
    yield* TestClock.adjust("5 minutes");
    yield* TestClock.adjust("2 seconds");
    yield* Deferred.await(changed);
    const done = yield* hub.command({
      ...source,
      action: "status",
      sessionId: started.snapshot.pending[0]!.id,
    });
    expect(done.message).toBe("Sign-in cancelled.");
    expect(done.snapshot.pending).toHaveLength(0);
    expect(f.calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
  }).pipe(Effect.provide(f.layers));
});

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
