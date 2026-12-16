// oxlint-disable effecttsgo/node-builtin-import -- The redirect fixture must exercise real HTTP transport behavior.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import { echoesUsageCredential, makeCliproxyApi, safeHubAccountError } from "./cliproxyApi.ts";

it("rejects even short credentials embedded in hub labels or response headers", () => {
  expect(
    echoesUsageCredential({ files: [{ name: "Echoed Bearer api-42 in name" }] }, "api-42"),
  ).toBe(true);
  expect(echoesUsageCredential("v8 api-42", "api-42")).toBe(true);
  expect(echoesUsageCredential(undefined, "api-42")).toBe(false);
  expect(echoesUsageCredential({ files: [{ name: "normal" }] }, "api-42")).toBe(false);
});

const config = {
  kind: "cliproxy",
  url: "http://hub.test:8317",
  managementKey: "management-secret",
  enabled: true,
} as const;
const accounts = [
  {
    id: "first.json",
    auth_index: "a",
    provider: "codex",
    email: "first@example.com",
    id_token: { chatgpt_account_id: "account-a" },
  },
  {
    id: "second.json",
    auth_index: "b",
    provider: "codex",
    email: "second@example.com",
    id_token: { chatgpt_account_id: "account-b" },
  },
];
const credit = (id: string, expires_at = "2099-01-01T00:00:00Z") => ({
  id,
  expires_at,
  status: "available",
  reset_type: "codex_rate_limits",
});
const RequestBody = Schema.Struct({
  auth_index: Schema.String,
  method: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  header: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  data: Schema.optional(Schema.String),
});
type RequestBody = typeof RequestBody.Type;
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(RequestBody));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function fixture(
  options: {
    accounts?: Array<{
      id: string;
      auth_index: string;
      provider: string;
      email?: string;
      disabled?: boolean;
      project_id?: string;
      id_token?: { chatgpt_account_id: string; plan_type?: string; chatgpt_plan_type?: string };
      cooldowns?: ReadonlyArray<Record<string, unknown>> | null;
    }>;
    upstream?: (request: RequestBody) => { status: number; body: unknown };
    cooldownStatus?: number;
    models?: (name: string) => Response;
  } = {},
) {
  const requests: Array<{ path: string; body?: RequestBody }> = [];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      expect(request.headers.authorization).toBe("Bearer management-secret");
      const path = new URL(request.url).pathname;
      const body =
        request.body._tag === "Uint8Array"
          ? decodeRequest(new TextDecoder().decode(request.body.body))
          : undefined;
      requests.push({ path, ...(body ? { body } : {}) });
      if (path.endsWith("/auth-files/models"))
        return HttpClientResponse.fromWeb(
          request,
          options.models?.(new URL(request.url).searchParams.get("name")!) ??
            Response.json({}, { status: 404 }),
        );
      if (path.endsWith("/auth-files"))
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ files: options.accounts ?? accounts }),
        );
      if (path.endsWith("/reset-quota"))
        return HttpClientResponse.fromWeb(
          request,
          Response.json({}, { status: options.cooldownStatus ?? 200 }),
        );
      expect(path).toMatch(/\/v0\/management\/api-call$/);
      expect(body?.header?.Authorization).toBe("Bearer $TOKEN$");
      const upstream = options.upstream?.(body!) ?? {
        status: 200,
        body: body?.url?.endsWith("/consume")
          ? { code: "reset" }
          : body?.url?.endsWith("/rate-limit-reset-credits")
            ? {
                credits: [
                  credit("later", "2099-02-01T00:00:00Z"),
                  credit("first"),
                  credit("expired", "2000-01-01T00:00:00Z"),
                  { ...credit("used"), status: "redeemed" },
                ],
              }
            : {
                plan_type: "pro",
                rate_limit: {
                  secondary_window: {
                    used_percent: 78,
                    reset_at: 4070908800,
                    limit_window_seconds: 604800,
                  },
                },
              },
      };
      return HttpClientResponse.fromWeb(
        request,
        Response.json({ status_code: upstream.status, body: encodeJson(upstream.body) }),
      );
    }),
  );
  return {
    requests,
    api: makeCliproxyApi.pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provide(NodeCrypto.layer),
    ),
  };
}

describe("CLIProxyAPI hub failures", () => {
  it.effect("does not follow a redirect from the hub", () =>
    Effect.gen(function* () {
      const redirectModes: Array<string | undefined> = [];
      // Stands in for fetch: following the hub's redirect would reach a host that answers.
      const fetch: typeof globalThis.fetch = async (_url, init) => {
        redirectModes.push(init?.redirect);
        if (init?.redirect === "error") throw new TypeError("fetch failed");
        return Response.json({ files: [] });
      };
      const api = yield* makeCliproxyApi.pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.provide(NodeCrypto.layer),
      );
      yield* Effect.flip(api.readAccounts(config));
      expect(redirectModes).toEqual(["error"]);
    }),
  );
});

describe("CLIProxyAPI built-in management API", () => {
  it.effect("keeps verified refreshes parallel so optional models and credits can finish", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const listed = yield* Deferred.make<void>();
      let hold = false;
      let inFlight = 0;
      let maxInFlight = 0;
      const http = HttpClient.make((request) =>
        Effect.gen(function* () {
          const path = new URL(request.url).pathname;
          if (path.endsWith("/auth-files") || path.endsWith("/credentials")) {
            if (hold) {
              inFlight += 1;
              maxInFlight = Math.max(maxInFlight, inFlight);
              if (inFlight === 2) yield* Deferred.succeed(listed, undefined);
              yield* Deferred.await(release);
              inFlight -= 1;
            }
            return HttpClientResponse.fromWeb(request, Response.json({ files: accounts }));
          }
          if (path.endsWith("/auth-files/models"))
            return yield* Effect.as(
              Effect.sleep("1 second"),
              HttpClientResponse.fromWeb(
                request,
                Response.json({ models: [{ id: "gpt-6.1-sol" }] }),
              ),
            );
          const body =
            request.body._tag === "Uint8Array"
              ? decodeRequest(new TextDecoder().decode(request.body.body))
              : undefined;
          const response = body?.url?.endsWith("/rate-limit-reset-credits")
            ? { credits: [credit("available")] }
            : { rate_limit: { primary_window: { used_percent: 25 } } };
          return yield* Effect.as(
            Effect.sleep("1 second"),
            HttpClientResponse.fromWeb(
              request,
              Response.json({ status_code: 200, body: encodeJson(response) }),
            ),
          );
        }),
      );
      const api = yield* makeCliproxyApi.pipe(Effect.provideService(HttpClient.HttpClient, http));
      yield* api.accountFiles(config);
      hold = true;
      const refresh = yield* Effect.all([api.readAccounts(config), api.readAccounts(config)], {
        concurrency: "unbounded",
      }).pipe(Effect.forkScoped);
      // A second listing queued behind the first cannot signal overlap until it is released.
      const overlap = yield* Deferred.await(listed).pipe(
        Effect.timeoutOption("3 seconds"),
        Effect.forkScoped,
      );
      yield* TestClock.adjust("3 seconds");
      expect((yield* Fiber.join(overlap))._tag).toBe("Some");
      yield* Deferred.succeed(release, undefined);
      yield* TestClock.adjust("1 second");
      const results = yield* Fiber.join(refresh);
      expect(maxInFlight).toBe(2);
      for (const result of results)
        for (const account of result.accounts) {
          expect(account.models).toEqual(["gpt-6.1-sol"]);
          expect(account.usageLimits.resetCredits?.availableCount).toBe(1);
        }
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect(
    "reads both accounts and their earliest unexpired credits without plugin endpoints",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1788710400000);
        const test = fixture();
        const api = yield* test.api;
        const { accounts: result } = yield* api.readAccounts(config);
        expect(result.map((account) => account.usageLimits.resetCredits)).toEqual([
          { availableCount: 2, nextCreditId: "first", nextExpiresAt: "2099-01-01T00:00:00.000Z" },
          { availableCount: 2, nextCreditId: "first", nextExpiresAt: "2099-01-01T00:00:00.000Z" },
        ]);
        expect(result[0]?.usageLimits.windows).toMatchObject([
          { id: "secondary", usedPercent: 78, kind: "weekly" },
        ]);
        const calls = test.requests.filter((request) => request.body?.url);
        expect(calls.map((request) => request.body?.auth_index).sort()).toEqual([
          "a",
          "a",
          "b",
          "b",
        ]);
        expect(
          calls.find((request) => request.body?.auth_index === "b")?.body?.header?.[
            "Chatgpt-Account-Id"
          ],
        ).toBe("account-b");
      }),
  );

  it.effect("names the models the hub routes to each account, when the hub lists them", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [...accounts, { ...accounts[1]!, id: "third.json", auth_index: "c" }],
        models: (name) =>
          name === "first.json"
            ? Response.json({ models: [{ id: "gpt-5.6-sol" }, { id: " " }] })
            : name === "third.json"
              ? Response.json({ models: [] })
              : Response.json({}, { status: 404 }),
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result.map((account) => account.models)).toEqual([["gpt-5.6-sol"], undefined, []]);
      expect(result[1]?.usageLimits.windows).toHaveLength(1);
    }),
  );

  it.effect("reads each account's cooldowns as CLIProxyAPI 8.0.61 lists them", () =>
    Effect.gen(function* () {
      const quota = {
        scope: "credential",
        reason: "credential_quota",
        retry_at: "2026-12-09T15:00:30.036305Z",
        remaining_seconds: 338970,
      };
      const model = {
        scope: "model",
        model_key: "claude-fable-5-2",
        reason: "quota",
        retry_at: "2026-12-06T06:00:20.000412Z",
        remaining_seconds: 47360,
        backoff_level: 0,
        http_status: 429,
      };
      const test = fixture({
        accounts: [
          { id: "limited.json", auth_index: "a", provider: "claude", cooldowns: [quota, model] },
          { id: "free.json", auth_index: "b", provider: "claude", cooldowns: [] },
          { id: "older-hub.json", auth_index: "c", provider: "claude" },
          // Hubs in home mode write null in place of the list.
          { id: "home-mode.json", auth_index: "d", provider: "claude", cooldowns: null },
        ],
      });
      const cooldowns = yield* (yield* test.api).cooldowns(config);
      expect([...cooldowns]).toEqual([
        [
          "limited.json",
          [
            { scope: "credential", retry_at: quota.retry_at },
            {
              scope: "model",
              model_key: "claude-fable-5-2",
              retry_at: model.retry_at,
              http_status: 429,
            },
          ],
        ],
        ["free.json", []],
        ["older-hub.json", null],
        ["home-mode.json", null],
      ]);
    }),
  );

  it.effect("resolves a missing usage plan from current, then legacy, token plans", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          { ...accounts[0]!, id_token: { chatgpt_account_id: "account-a", plan_type: "free" } },
          {
            ...accounts[1]!,
            id_token: {
              chatgpt_account_id: "account-b",
              plan_type: "go",
              chatgpt_plan_type: "plus",
            },
          },
          {
            ...accounts[1]!,
            id: "third.json",
            auth_index: "c",
            id_token: { chatgpt_account_id: "account-c", chatgpt_plan_type: "free" },
          },
        ],
        upstream: (request) => ({
          status: 200,
          body: {
            ...(request.auth_index === "a" ? { plan_type: "plus" } : {}),
            rate_limit: { primary_window: { used_percent: 12 } },
          },
        }),
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result.map((account) => [account.plan, account.usageLimits.windows[0]?.kind])).toEqual(
        [
          ["ChatGPT Plus Subscription", "session"],
          ["ChatGPT Go Subscription", "monthly"],
          ["ChatGPT Free Subscription", "monthly"],
        ],
      );
    }),
  );

  it.effect.each([
    "https://tools.test/cliproxy",
    "https://tools.test/cliproxy/management.html",
    "https://tools.test/cliproxy/management.html?tab=accounts",
  ])("keeps the path of a hub served under a prefix: %s", (url) =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      yield* api.readAccounts({ ...config, url });
      expect(test.requests.length).toBeGreaterThan(0);
      expect(
        test.requests.every((request) => request.path.startsWith("/cliproxy/v0/management/")),
      ).toBe(true);
    }),
  );

  it.effect("keeps usage when the credits endpoint fails", () =>
    Effect.gen(function* () {
      const test = fixture({
        upstream: (request) =>
          request.url?.endsWith("rate-limit-reset-credits")
            ? { status: 503, body: { token: "do-not-publish" } }
            : { status: 200, body: { rate_limit: { primary_window: { used_percent: 12 } } } },
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result[0]?.usageLimits.windows[0]?.usedPercent).toBe(12);
      expect(result[0]?.usageLimits.resetCredits).toBeUndefined();
    }),
  );

  it.effect("isolates a failed account and never publishes upstream error bodies", () =>
    Effect.gen(function* () {
      const test = fixture({
        upstream: (request) =>
          request.auth_index === "a"
            ? { status: 401, body: { token: "do-not-publish" } }
            : {
                status: 200,
                body: request.url?.endsWith("rate-limit-reset-credits")
                  ? { credits: [] }
                  : { rate_limit: { primary_window: { used_percent: 12 } } },
              },
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result[0]?.usageLimits.unavailable).toEqual({
        reason: "probeFailed",
        message: "The provider refused the hub request (HTTP 401).",
      });
      expect(result[1]?.usageLimits.windows[0]?.usedPercent).toBe(12);
      expect(encodeJson(result)).not.toContain("do-not-publish");
    }),
  );

  it.effect("maps Claude scoped windows without a scheduler plugin", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ ...accounts[0]!, provider: "claude" }],
        // The usage endpoint answers 429 to requests without a Claude Code user agent.
        upstream: (request) => ({
          status: request.header?.["User-Agent"]?.startsWith("claude-code/") ? 200 : 429,
          body: {
            five_hour: { utilization: 10, resets_at: null },
            seven_day: { utilization: 50, resets_at: "2099-01-01T00:00:00Z" },
            limits: [
              {
                kind: "weekly_scoped",
                percent: 80,
                resets_at: null,
                scope: { model: { display_name: "Fable" } },
              },
            ],
          },
        }),
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(
        result[0]?.usageLimits.windows.map((window) => [window.id, window.usedPercent]),
      ).toEqual([
        ["five_hour", 10],
        ["seven_day", 50],
        ["seven_day_fable", 80],
      ]);
    }),
  );

  it.effect("reads an xAI account as Grok with Grok CLI headers", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ id: "xai.json", auth_index: "x", provider: "xai", email: "x@example.com" }],
        upstream: () => ({
          status: 200,
          body: {
            config: {
              creditUsagePercent: 40,
              currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2099-01-01T00:00:00Z" },
            },
          },
        }),
      });
      const {
        accounts: [account],
      } = yield* (yield* test.api).readAccounts(config);
      expect(account).toMatchObject({ driver: "grok", email: "x@example.com" });
      expect(account?.usageLimits.windows).toMatchObject([
        { id: "subscription", kind: "weekly", usedPercent: 40 },
      ]);
      const call = test.requests.find((request) => request.body?.url)?.body;
      expect(call?.method).toBe("GET");
      expect(call?.url).toBe("https://cli-chat-proxy.grok.com/v1/billing?format=credits");
      expect(call?.header).toMatchObject({
        "x-xai-token-auth": "xai-grok-cli",
        "x-grok-client-version": expect.any(String),
        "User-Agent": expect.stringMatching(/^grok-cli\//),
      });
    }),
  );

  it.effect("pins redemption to the displayed credit and clears only that account's cooldown", () =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      expect(yield* api.consume(config, "second.json", "credit-b")).toEqual({ outcome: "reset" });
      expect(yield* api.consume(config, "second.json", "credit-b")).toEqual({ outcome: "reset" });
      const redemptions = test.requests.filter((request) =>
        request.body?.url?.endsWith("/consume"),
      );
      expect(redemptions).toHaveLength(2);
      expect(redemptions[0]?.body?.data).toBe(redemptions[1]?.body?.data);
      expect(redemptions[0]?.body?.data).toBe(
        encodeJson({
          redeem_request_id: "519d5243-011a-5b7b-91f3-44d85f095705",
          credit_id: "credit-b",
        }),
      );
      expect(
        test.requests
          .filter((request) => request.path.endsWith("/reset-quota"))
          .map((request) => request.body?.auth_index),
      ).toEqual(["b", "b"]);
    }),
  );

  it.effect("skips disabled accounts and rejects redemption on them", () =>
    Effect.gen(function* () {
      const test = fixture({ accounts: [{ ...accounts[0]!, disabled: true }] });
      const api = yield* test.api;
      expect(yield* api.readAccounts(config)).toMatchObject({
        accounts: [],
        unreadProviders: [],
        hubAccountStates: [expect.objectContaining({ disabled: true })],
      });
      expect((yield* api.consume(config, "first.json", "credit").pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      expect(test.requests.every((request) => request.path.endsWith("/auth-files"))).toBe(true);
    }),
  );

  it.effect("names the providers of enabled accounts it cannot read", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          { id: "kimi.json", auth_index: "k", provider: "kimi-ai" },
          { id: "gemini.json", auth_index: "g", provider: "antigravity" },
          { id: "other.json", auth_index: "o", provider: "kimi-ai" },
          { id: "off.json", auth_index: "x", provider: "qwen", disabled: true },
        ],
      });
      const api = yield* test.api;
      expect(yield* api.readAccounts(config)).toEqual({
        accounts: [],
        unreadProviders: ["antigravity", "kimi-ai"],
        hubAccountStates: [],
      });
      expect(test.requests.every((request) => request.path.endsWith("/auth-files"))).toBe(true);
    }),
  );
});

it.effect("probes v8, uses PATCH and encodes exactly one credential in DELETE", () => {
  const requests: { method: string; url: string; body: unknown }[] = [];
  let v8 = true;
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push({
        method: request.method,
        url: request.url,
        body:
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : undefined,
      });
      const url = new URL(request.url);
      return HttpClientResponse.fromWeb(
        request,
        url.pathname === "/v8/management/credentials" && request.method === "GET" && !v8
          ? Response.json({}, { status: 404, headers: { "X-CPA-VERSION": "8.0.61" } })
          : Response.json(request.method === "GET" ? { files: [] } : { status: "ok" }, {
              headers: { "X-CPA-VERSION": "8.0.61" },
            }),
      );
    }),
  );
  return Effect.gen(function* () {
    const api = yield* makeCliproxyApi;
    expect(yield* api.accountFiles(config)).toEqual({
      files: [],
      v8: true,
      targetedRecovery: true,
    });
    yield* api.setDisabled(config, "one.json", true, true);
    yield* api.remove(config, "odd &all=true?#.json", true);
    const deletion = new URL(requests[2]!.url);
    expect(requests[1]).toMatchObject({
      method: "PATCH",
      body: { name: "one.json", disabled: true },
    });
    expect(deletion.pathname).toBe("/v8/management/credentials");
    expect(deletion.searchParams.get("name")).toBe("odd &all=true?#.json");
    expect(deletion.searchParams.has("all")).toBe(false);
    expect([...deletion.searchParams.keys()]).toEqual(["name"]);
    v8 = false;
    expect(yield* api.accountFiles(config)).toEqual({
      files: [],
      v8: false,
      targetedRecovery: false,
    });
    yield* api.remove(config, "one.json", false);
    expect(new URL(requests.at(-1)!.url).pathname).toBe("/v0/management/auth-files");
  }).pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.provide(NodeCrypto.layer));
});

it.effect(
  "never falls back or retries a refused management key and allows only known error text",
  () => {
    let count = 0;
    const http = HttpClient.make((request) =>
      Effect.promise(async () => {
        count += 1;
        await Promise.resolve();
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ error: "secret-management-token" }, { status: 401 }),
        );
      }),
    );
    return Effect.gen(function* () {
      const api = yield* makeCliproxyApi;
      const failures = yield* Effect.all(
        Array.from({ length: 6 }, (_, index) =>
          index % 2
            ? api.accountFiles(config).pipe(
                Effect.flip,
                Effect.map((error) => error.detail),
              )
            : api.readAccounts(config).pipe(
                Effect.flip,
                Effect.map((error) => error.detail),
              ),
        ),
        { concurrency: "unbounded" },
      );
      expect(count).toBe(1);
      for (const failure of failures)
        expect(failure).toBe(
          "The hub refused the management key. Update this hub's management key in mTalk.",
        );
      yield* api.accountFiles({ ...config, managementKey: "changed" }).pipe(Effect.flip);
      expect(count).toBe(2);
    }).pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.provide(NodeCrypto.layer));
  },
);

it.effect.each([
  ["failed to start callback server", 500, "Another sign-in is using the callback port."],
  [
    "Authenticated account does not match target credential",
    400,
    "Sign in with the account you selected on this hub.",
  ],
  ["token=private; arbitrary hub text", 502, "The hub refused (HTTP 502)"],
] as const)("allows only known management error text: %s", ([error, status, expected]) => {
  const http = HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ error }, { status }))),
  );
  return Effect.gen(function* () {
    const api = yield* makeCliproxyApi;
    expect((yield* api.startSignIn(config, "claude", true, true).pipe(Effect.flip)).detail).toBe(
      expected,
    );
  }).pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.provide(NodeCrypto.layer));
});

it.effect("recovers from 403 and remembers every refused key across normalized hub URLs", () => {
  let count = 0;
  let status = 403;
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      count += 1;
      return HttpClientResponse.fromWeb(request, Response.json({ files: [] }, { status }));
    }),
  );
  return Effect.gen(function* () {
    const api = yield* makeCliproxyApi;
    yield* api.accountFiles(config).pipe(Effect.flip);
    status = 200;
    expect((yield* api.accountFiles(config)).files).toEqual([]);
    status = 401;
    for (const managementKey of ["bad-a", "bad-b", "bad-a", "bad-b"])
      yield* api
        .accountFiles({
          ...config,
          managementKey,
          url: count % 2 ? `${config.url}/management.html?tab=accounts` : `${config.url}/`,
        })
        .pipe(Effect.flip);
    expect(count).toBe(4);
    api.clearRefused(config.url);
    status = 200;
    expect((yield* api.accountFiles({ ...config, managementKey: "bad-a" })).files).toEqual([]);
    expect(count).toBe(5);
  }).pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.provide(NodeCrypto.layer));
});

it.effect.each([
  ["Timeout waiting for OAuth callback", "The sign-in timed out; start again."],
  ["Bad request", "The provider declined sign-in; start again."],
  [
    "Failed to exchange authorization code for tokens",
    "The provider did not accept the sign-in; start again.",
  ],
  ["State code error", "That address belongs to another sign-in attempt."],
  ["private unknown error", "The sign-in failed; start again."],
] as const)("maps sign-in status safely: %s", ([error, expected]) =>
  Effect.sync(() => {
    expect(safeHubAccountError({ error }, 200)).toBe(expected);
  }),
);

it.live("refuses a real HTTP 307 without sending the callback body to its target", () =>
  Effect.gen(function* () {
    let targetRequests = 0;
    const target = yield* Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<NodeHttp.Server>((resolve) => {
            const server = NodeHttp.createServer((_request, response) => {
              targetRequests += 1;
              response.end("{}");
            });
            server.listen(0, "127.0.0.1", () => resolve(server));
          }),
      ),
      (server) =>
        Effect.promise(
          () =>
            new Promise<void>((resolve, reject) =>
              server.close((error) => (error ? reject(error) : resolve())),
            ),
        ),
    );
    const targetAddress = target.address();
    if (!targetAddress || typeof targetAddress === "string") throw new Error("Missing test port");
    const redirect = yield* Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<NodeHttp.Server>((resolve) => {
            const server = NodeHttp.createServer((_request, response) => {
              response.writeHead(307, {
                Location: `http://127.0.0.1:${targetAddress.port}/callback`,
              });
              response.end();
            });
            server.listen(0, "127.0.0.1", () => resolve(server));
          }),
      ),
      (server) =>
        Effect.promise(
          () =>
            new Promise<void>((resolve, reject) =>
              server.close((error) => (error ? reject(error) : resolve())),
            ),
        ),
    );
    const address = redirect.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    const api = yield* makeCliproxyApi;
    const result = yield* api
      .submitCallback(
        { url: `http://127.0.0.1:${address.port}`, managementKey: "test" },
        "claude",
        "http://localhost/?state=s&code=private",
        true,
      )
      .pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    expect(targetRequests).toBe(0);
  }).pipe(Effect.provide(Layer.mergeAll(FetchHttpClient.layer, NodeCrypto.layer))),
);

it.effect("probes and caches Codex account capabilities and carries createdAt", () => {
  let modelCalls = 0;
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      if (url.pathname === "/v0/management/auth-files") {
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            files: [
              {
                id: "codex-a.json",
                name: "codex-a.json",
                provider: "codex",
                email: "alice@example.com",
                auth_index: "idx-a",
                created_at: "2026-12-10T10:00:00.000Z",
                account_id: "acct-a",
              },
            ],
          }),
        );
      }
      if (url.pathname === "/v0/management/api-call") {
        const body =
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : {};
        if (typeof body.url === "string" && body.url.includes("/codex/models")) {
          modelCalls += 1;
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              status_code: 200,
              body: JSON.stringify({
                models: [
                  {
                    slug: "gpt-6.3-astra",
                    visibility: "list",
                    service_tiers: [{ id: "priority" }, { id: "ultrafast" }],
                    additional_speed_tiers: ["fast", "ultrafast"],
                    available_access_programs: {
                      cyber: ["standard", "redteam"],
                      daybreak_availability: "eligible",
                    },
                  },
                  {
                    slug: "hidden-internal",
                    visibility: "hide",
                    service_tiers: [{ id: "hidden-tier" }],
                    additional_speed_tiers: ["ultrafast-hidden"],
                    available_access_programs: {
                      cyber: ["hidden-cyber"],
                      daybreak_availability: "hidden-eligible",
                    },
                  },
                ],
              }),
            }),
          );
        }
        return HttpClientResponse.fromWeb(request, Response.json({ status_code: 200, body: "{}" }));
      }
      if (url.pathname.includes("/auth-files/models")) {
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ models: [{ id: "claude-fable-5-2" }, { id: "claude-opus-5-5" }] }),
        );
      }
      return HttpClientResponse.fromWeb(request, new Response("not found", { status: 404 }));
    }),
  );

  return Effect.gen(function* () {
    const api = yield* makeCliproxyApi;
    const hub = { url: "http://127.0.0.1:8317", managementKey: "secret" };
    const { files } = yield* api.accountFiles(hub);
    expect(files).toHaveLength(1);
    expect(files[0]!.created_at).toBe("2026-12-10T10:00:00.000Z");

    const first = yield* api.probeCapabilities(hub, files[0]!);
    expect(first?.models).toEqual(["gpt-6.3-astra"]);
    expect([...(first?.speedTiers ?? [])].toSorted()).toEqual(["fast", "priority", "ultrafast"]);
    expect([...(first?.cyberAccess ?? [])].toSorted()).toEqual(["redteam", "standard"]);
    expect(first?.daybreak).toBe("eligible");
    expect(modelCalls).toBe(1);

    // Cached within TTL without force.
    const cached = yield* api.probeCapabilities(hub, files[0]!);
    expect(cached?.models).toEqual(["gpt-6.3-astra"]);
    expect(modelCalls).toBe(1);

    // Replacing the login under the same filename does not inherit cached capabilities.
    const replaced = {
      ...files[0]!,
      email: "bob@example.com",
      auth_index: "idx-b",
    };
    expect(api.cachedCapabilities(hub, replaced, 0)).toBeUndefined();

    // TTL expiry after 31 minutes triggers a fresh probe.
    yield* TestClock.adjust("31 minutes");
    yield* api.probeCapabilities(hub, files[0]!);
    expect(modelCalls).toBe(2);

    // Claude probe uses routed models.
    const claudeCap = yield* api.probeCapabilities(hub, {
      ...files[0]!,
      id: "claude-a.json",
      name: "claude-a.json",
      provider: "claude",
      auth_index: "idx-c",
    });
    expect(claudeCap?.models).toEqual(["claude-fable-5-2", "claude-opus-5-5"]);

    // readAccounts attaches createdAt and cached capabilities on hubAccountStates.
    const read = yield* api.readAccounts(hub);
    expect(read.hubAccountStates[0]?.createdAt).toBe("2026-12-10T10:00:00.000Z");
    expect(read.hubAccountStates[0]?.capabilities?.models).toEqual(["gpt-6.3-astra"]);
  }).pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.provide(NodeCrypto.layer));
});

it.effect(
  "prefers fresh Claude routed models over stale cached capabilities during readAccounts",
  () => {
    let claudeModels: readonly { readonly id: string }[] = [
      { id: "claude-fable-5-2" },
      { id: "claude-opus-5-5" },
    ];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        const url = new URL(request.url);
        if (url.pathname === "/v0/management/auth-files") {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              files: [
                {
                  id: "claude-a.json",
                  name: "claude-a.json",
                  provider: "claude",
                  email: "alice@example.com",
                  auth_index: "idx-c",
                },
              ],
            }),
          );
        }
        if (url.pathname.includes("/auth-files/models")) {
          return HttpClientResponse.fromWeb(request, Response.json({ models: claudeModels }));
        }
        if (url.pathname === "/v0/management/api-call") {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ status_code: 200, body: "{}" }),
          );
        }
        return HttpClientResponse.fromWeb(request, new Response("not found", { status: 404 }));
      }),
    );

    return Effect.gen(function* () {
      const api = yield* makeCliproxyApi;
      const hub = { url: "http://127.0.0.1:8318", managementKey: "secret" };
      const { files } = yield* api.accountFiles(hub);
      const probed = yield* api.probeCapabilities(hub, files[0]!);
      expect(probed?.models).toEqual(["claude-fable-5-2", "claude-opus-5-5"]);

      // Subsequent refresh removes Fable from routed models; readAccounts must show the fresh list.
      claudeModels = [{ id: "claude-opus-5-5" }];
      const refreshed = yield* api.readAccounts(hub);
      expect(refreshed.hubAccountStates[0]?.capabilities?.models).toEqual(["claude-opus-5-5"]);
    }).pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.provide(NodeCrypto.layer));
  },
);
