import {
  hubAuthFileFields,
  hubAccountState,
  providerErrorText,
} from "../mtalk/usage/hubAccountState.ts";
import {
  ProviderDriverKind,
  UsageLimitSourceError,
  type HubAccountCapabilities,
  type ProviderConsumeResetCreditResult,
  type ServerProviderUsageWindow,
  type UsageLimitSourceAccount,
  type UsageHubAccountState,
  type UsageLimitSourceConfig,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import { codexPlanLabel } from "../provider/CodexProvider.ts";
import { codexRateLimitsToLimits } from "../provider/codexUsageLimits.ts";
import { claudeUsageResponseToLimits } from "../provider/claudeUsageLimits.ts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

/** A hub with its management key already read from wherever the setting keeps it. */
export interface CliproxyHub {
  readonly url: UsageLimitSourceConfig["url"];
  readonly managementKey: string;
}

const AuthFile = Schema.Struct({
  ...hubAuthFileFields,
  id: Schema.String,
  auth_index: Schema.String,
  name: Schema.optional(Schema.String),
  path: Schema.optional(Schema.String),
  source: Schema.optional(Schema.String),
  runtime_only: Schema.optional(Schema.Boolean),
  oauth_provider: Schema.optional(Schema.String),
  provider: Schema.String,
  email: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
  id_token: Schema.optional(
    Schema.Struct({
      chatgpt_account_id: Schema.optional(Schema.String),
      chatgpt_plan_type: Schema.optional(Schema.String),
      plan_type: Schema.optional(Schema.String),
    }),
  ),
});
const AuthFiles = Schema.Struct({ files: Schema.Array(AuthFile) });
const HubCooldown = Schema.Struct({
  scope: Schema.optional(Schema.NullOr(Schema.String)),
  model_key: Schema.optional(Schema.NullOr(Schema.String)),
  retry_at: Schema.optional(Schema.NullOr(Schema.String)),
  http_status: Schema.optional(Schema.NullOr(Schema.Number)),
});
export type HubCooldown = typeof HubCooldown.Type;
// Read apart from AuthFiles so a hub that changes this shape cannot break the usage read.
const AuthFileCooldowns = Schema.Struct({
  files: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      cooldowns: Schema.optional(Schema.NullOr(Schema.Array(HubCooldown))),
    }),
  ),
});
const AuthFileModels = Schema.Struct({
  models: Schema.Array(Schema.Struct({ id: Schema.String })),
});
const CodexModelsCatalog = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      slug: Schema.String,
      visibility: Schema.optional(Schema.NullOr(Schema.String)),
      service_tiers: Schema.optional(
        Schema.NullOr(Schema.Array(Schema.Struct({ id: Schema.String }))),
      ),
      additional_speed_tiers: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
      available_access_programs: Schema.optional(
        Schema.NullOr(
          Schema.Struct({
            cyber: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
            daybreak_availability: Schema.optional(Schema.NullOr(Schema.String)),
          }),
        ),
      ),
    }),
  ),
});
const ApiResponse = Schema.Struct({ status_code: Schema.Number, body: Schema.String });
const CodexWindow = Schema.Struct({
  used_percent: Schema.Number,
  reset_at: Schema.optional(Schema.NullOr(Schema.Number)),
  limit_window_seconds: Schema.optional(Schema.Number),
});
const CodexUsage = Schema.Struct({
  plan_type: Schema.optional(Schema.String),
  rate_limit: Schema.NullOr(
    Schema.Struct({
      primary_window: Schema.optional(Schema.NullOr(CodexWindow)),
      secondary_window: Schema.optional(Schema.NullOr(CodexWindow)),
    }),
  ),
});
const OPTIONAL_HUB_CALL_TIMEOUT = "2 seconds";
// The usage endpoint can report a window without a utilization, as the CLI's own schema allows.
const ClaudeWindow = Schema.Struct({
  utilization: Schema.NullOr(Schema.Number),
  resets_at: Schema.NullOr(Schema.String),
});
const ClaudeUsage = Schema.Struct({
  five_hour: Schema.optional(Schema.NullOr(ClaudeWindow)),
  seven_day: Schema.optional(Schema.NullOr(ClaudeWindow)),
  spend: Schema.optional(Schema.Unknown),
  extra_usage: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        is_enabled: Schema.Boolean,
        monthly_limit: Schema.NullOr(Schema.Number),
        used_credits: Schema.NullOr(Schema.Number),
        utilization: Schema.NullOr(Schema.Number),
      }),
    ),
  ),
  limits: Schema.optional(
    Schema.Array(
      Schema.Struct({
        kind: Schema.String,
        percent: Schema.optional(Schema.NullOr(Schema.Number)),
        resets_at: Schema.optional(Schema.NullOr(Schema.String)),
        scope: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              model: Schema.optional(Schema.NullOr(Schema.Struct({ display_name: Schema.String }))),
            }),
          ),
        ),
      }),
    ),
  ),
});
const CreditList = Schema.Struct({
  credits: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      status: Schema.String,
      reset_type: Schema.String,
      expires_at: Schema.String,
    }),
  ),
});

const decodeAuthFiles = Schema.decodeUnknownEffect(AuthFiles);
const decodeAuthFileCooldowns = Schema.decodeUnknownEffect(AuthFileCooldowns);
const decodeAuthFileModels = Schema.decodeUnknownEffect(AuthFileModels);
const decodeCodexModelsCatalog = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CodexModelsCatalog),
);
const CAPABILITIES_CACHE_TTL_MS = 30 * 60_000;
const CODEX_MODELS_CATALOG_URL =
  "https://chatgpt.com/backend-api/codex/models?client_version=0.177.1";
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeApiResponse = Schema.decodeUnknownEffect(ApiResponse);
const decodeCreditList = Schema.decodeUnknownEffect(Schema.fromJsonString(CreditList));
const decodeClaudeUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(ClaudeUsage));
const decodeCodexUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(CodexUsage));
const GROK_USAGE_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const GrokUsageResponse = Schema.Struct({
  config: Schema.optional(
    Schema.Struct({
      creditUsagePercent: Schema.optional(Schema.Number),
      currentPeriod: Schema.optional(
        Schema.Struct({
          type: Schema.optional(Schema.String),
          start: Schema.optional(Schema.Unknown),
          end: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
});

function parsePeriodBoundary(value: string | undefined) {
  if (
    !value ||
    value !== value.trim() ||
    !/^(?:\d{4}|[+-]\d{6})-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?|24:00(?::00(?:\.0+)?)?)(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
      value,
    )
  ) {
    return Number.NaN;
  }
  // Date parsing can normalize impossible calendar dates instead of rejecting them.
  const datePart = value.slice(0, value.indexOf("T"));
  const date = DateTime.make(`${datePart}T00:00:00.000Z`);
  if (Option.isNone(date)) return Number.NaN;
  const parts = DateTime.toPartsUtc(date.value);
  if (parts.month !== Number(datePart.slice(-5, -3)) || parts.day !== Number(datePart.slice(-2))) {
    return Number.NaN;
  }
  return Date.parse(value);
}

function grokUsageResponseToLimits(response: typeof GrokUsageResponse.Type, checkedAt: string) {
  const period = response.config?.currentPeriod;
  const periodType = period?.type?.replace(/^USAGE_PERIOD_TYPE_/, "");
  const kind = periodType === "WEEKLY" ? "weekly" : periodType === "MONTHLY" ? "monthly" : "other";
  const start = typeof period?.start === "string" ? parsePeriodBoundary(period.start) : NaN;
  const end = parsePeriodBoundary(period?.end);
  const windowDurationMins = Math.round((end - start) / 60_000);
  let usedPercent = response.config?.creditUsagePercent;
  if (usedPercent === undefined && (kind === "weekly" || kind === "monthly") && start < end) {
    // Grok omits a zero percentage while retaining the complete subscription period.
    usedPercent = 0;
  }
  if (usedPercent === undefined || !Number.isFinite(usedPercent)) {
    return makeUsageLimits({ checkedAt, windows: [] });
  }
  const reset = period?.end ? DateTime.make(period.end) : Option.none();
  const window: ServerProviderUsageWindow = {
    id: "subscription",
    kind,
    label: kind === "weekly" ? "Weekly" : kind === "monthly" ? "Monthly" : "Subscription",
    usedPercent: clampPercent(usedPercent),
    ...(Option.isSome(reset) ? { resetsAt: DateTime.formatIso(reset.value) } : {}),
    ...(windowDurationMins > 0 ? { windowDurationMins } : {}),
  };
  return makeUsageLimits({ checkedAt, windows: [window] });
}

const decodeGrokUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(GrokUsageResponse));
const isUsageLimitSourceError = Schema.is(UsageLimitSourceError);

// Extra CAs can fix untrusted chains; expiry/hostname failures report codes only.
const UNTRUSTED_CERTIFICATE_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

// fetch wraps Node error codes in generic TypeErrors.
const nodeErrorCode = (cause: unknown) => {
  for (let error = cause, depth = 0; error instanceof Error && depth < 3; depth += 1) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code)) return code;
    error = error.cause;
  }
  return undefined;
};

// A misconfigured endpoint can echo Authorization in a label or a provider error.
export function echoesUsageCredential(response: unknown, key: string) {
  if (!key) return false;
  return (JSON.stringify(response) ?? "").includes(JSON.stringify(key).slice(1, -1));
}

// Hub responses can contain credentials; expose only failure kind, HTTP status or Node code.
const describeManagementFailure = (error: unknown) => {
  if (Cause.isTimeoutError(error)) return "The hub did not answer within 15 seconds.";
  if (HttpClientError.isHttpClientError(error)) {
    const reason = error.reason;
    if (reason._tag === "StatusCodeError") {
      return `The hub answered with HTTP ${reason.response.status}.`;
    }
    const code = reason._tag === "TransportError" ? nodeErrorCode(reason.cause) : undefined;
    if (code !== undefined && UNTRUSTED_CERTIFICATE_CODES.has(code)) {
      return `The hub's TLS certificate is not trusted (${code}). If it comes from a private CA, add that CA to NODE_EXTRA_CA_CERTS.`;
    }
    if (code !== undefined) return `The hub request failed (${code}).`;
  }
  return "The hub management request failed.";
};
const decodeConsumeResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      code: Schema.Literals(["reset", "nothing_to_reset", "no_credit", "already_redeemed"]),
    }),
  ),
);

const CODEX_BASE = "https://chatgpt.com/backend-api/wham";
const CREDIT_URL = `${CODEX_BASE}/rate-limit-reset-credits`;

const CREDIT_REDEEM_NAMESPACE = new Uint8Array([
  0x6f, 0x1c, 0x2a, 0x9e, 0x2d, 0x4b, 0x4c, 0x1e, 0x9a, 0x7f, 0x3b, 0x8d, 0x5e, 0x0c, 0x1a, 0x42,
]);

// UUIDv5 per account and credit also deduplicates retries across T3 environments.
const creditRedeemRequestId = Effect.fn("CliproxyApi.creditRedeemRequestId")(function* (
  accountId: string,
  creditId: string,
) {
  const digest = yield* Digest.Digest;
  const name = new TextEncoder().encode(`${accountId}:${creditId}`);
  const input = new Uint8Array(CREDIT_REDEEM_NAMESPACE.length + name.length);
  input.set(CREDIT_REDEEM_NAMESPACE);
  input.set(name, CREDIT_REDEEM_NAMESPACE.length);
  const bytes = (yield* digest.digest(Digest.sha1, input).pipe(Effect.orDie)).slice(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Hex.encode(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
});

type AuthFile = typeof AuthFile.Type;
/** Sends one upstream request with the account's token, as GET or as a JSON POST of `data`. */
type HubCall = (
  url: string,
  data?: unknown,
) => Effect.Effect<string, UsageLimitSourceError | Schema.SchemaError>;
type HubReading = Omit<UsageLimitSourceAccount, "id" | "driver">;
interface HubProvider {
  readonly driver: ProviderDriverKind;
  readonly header: (account: AuthFile) => Record<string, string>;
  readonly read: (input: {
    readonly account: AuthFile;
    readonly call: HubCall;
    readonly checkedAt: string;
  }) => Effect.Effect<HubReading, UsageLimitSourceError | Schema.SchemaError>;
}

const listedIdentity = (account: AuthFile) => ({
  ...(account.email ? { email: account.email } : {}),
  ...(account.id_token?.chatgpt_account_id?.trim()
    ? { workspaceId: account.id_token.chatgpt_account_id.trim() }
    : {}),
});

const credits = Effect.fn("CliproxyApi.credits")(function* (call: HubCall) {
  const response = yield* decodeCreditList(yield* call(CREDIT_URL));
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  return response.credits
    .filter(
      (credit) =>
        credit.reset_type === "codex_rate_limits" &&
        credit.status === "available" &&
        Date.parse(credit.expires_at) > now,
    )
    .toSorted((a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at));
});

const CODEX_HUB: HubProvider = {
  driver: ProviderDriverKind.make("codex"),
  header: (account) => ({
    Authorization: "Bearer $TOKEN$",
    "Content-Type": "application/json",
    "OpenAI-Beta": "codex-1",
    Originator: "Codex Desktop",
    ...(account.id_token?.chatgpt_account_id
      ? { "Chatgpt-Account-Id": account.id_token.chatgpt_account_id }
      : {}),
  }),
  read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
    const [usage, available] = yield* Effect.all(
      [
        call(`${CODEX_BASE}/usage`).pipe(Effect.flatMap(decodeCodexUsage)),
        credits(call).pipe(
          Effect.timeoutOption(OPTIONAL_HUB_CALL_TIMEOUT),
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        ),
      ],
      { concurrency: 2 },
    );
    const toWindow = (window: typeof CodexWindow.Type | null | undefined) =>
      window
        ? {
            usedPercent: window.used_percent,
            resetsAt: window.reset_at ?? null,
            ...(window.limit_window_seconds === undefined
              ? {}
              : { windowDurationMins: window.limit_window_seconds / 60 }),
          }
        : null;
    const next = available?.[0];
    const planType =
      usage.plan_type ?? account.id_token?.plan_type ?? account.id_token?.chatgpt_plan_type;
    return {
      ...listedIdentity(account),
      plan: codexPlanLabel(planType),
      usageLimits: {
        ...codexRateLimitsToLimits({
          checkedAt,
          snapshot: {
            planType: planType ?? null,
            primary: toWindow(usage.rate_limit?.primary_window),
            secondary: toWindow(usage.rate_limit?.secondary_window),
          },
        }),
        ...(available
          ? {
              resetCredits: {
                availableCount: available.length,
                ...(next
                  ? {
                      nextCreditId: next.id,
                      nextExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(next.expires_at)),
                    }
                  : {}),
              },
            }
          : {}),
      },
    };
  }),
};

const GROK_CLI_VERSION = "1.0.77";

// Keyed by the auth-files `provider`; accounts of any other provider are skipped.
const HUB_PROVIDERS = new Map<string, HubProvider>([
  ["codex", CODEX_HUB],
  [
    "claude",
    {
      driver: ProviderDriverKind.make("claudeAgent"),
      header: () => ({
        Authorization: "Bearer $TOKEN$",
        "anthropic-beta": "oauth-2025-04-20",
        // The OAuth usage endpoint can return 429 without a Claude Code user agent.
        "User-Agent": "claude-code/2.1.273",
      }),
      read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
        const usage = yield* decodeClaudeUsage(
          yield* call("https://api.anthropic.com/api/oauth/usage"),
        );
        const model_scoped = (usage.limits ?? []).flatMap((limit) =>
          limit.kind === "weekly_scoped" && limit.scope?.model && typeof limit.percent === "number"
            ? [
                {
                  display_name: limit.scope.model.display_name,
                  utilization: limit.percent,
                  resets_at: limit.resets_at ?? null,
                },
              ]
            : [],
        );
        const weeklyAll = (usage.limits ?? []).find(
          (limit) =>
            limit.kind === "weekly_all" &&
            typeof limit.percent === "number" &&
            typeof limit.resets_at === "string" &&
            limit.resets_at.length > 0,
        );
        const sevenDay = weeklyAll
          ? { utilization: weeklyAll.percent!, resets_at: weeklyAll.resets_at! }
          : (usage.seven_day ?? null);
        const rateLimits = {
          five_hour: usage.five_hour ?? null,
          seven_day: sevenDay,
          model_scoped,
          spend: usage.spend,
          extra_usage: usage.extra_usage ?? null,
        };
        return {
          ...listedIdentity(account),
          plan: "Claude Subscription",
          usageLimits: claudeUsageResponseToLimits({
            checkedAt,
            response: { rate_limits_available: true, rate_limits: rateLimits },
          }).limits,
        };
      }),
    },
  ],
  [
    "xai",
    {
      driver: ProviderDriverKind.make("grok"),
      header: () => ({
        Authorization: "Bearer $TOKEN$",
        "x-xai-token-auth": "xai-grok-cli",
        "x-grok-client-version": GROK_CLI_VERSION,
        "User-Agent": `grok-cli/${GROK_CLI_VERSION}`,
      }),
      read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
        const usage = yield* decodeGrokUsage(yield* call(GROK_USAGE_URL));
        return {
          ...listedIdentity(account),
          usageLimits: grokUsageResponseToLimits(usage, checkedAt),
        };
      }),
    },
  ],
]);

export function safeHubAccountError(payload: unknown, status: number): string {
  const text =
    payload && typeof payload === "object" && "error" in payload ? payload.error : undefined;
  switch (text) {
    case "failed to start callback server":
      return "Another sign-in is using the callback port.";
    case "unknown or expired state":
      return "The hub restarted; start again.";
    case "Authenticated account does not match target credential":
      return "Sign in with the account you selected on this hub.";
    case "auth file not found":
      return "That account changed on the hub; the list is refreshed.";
    case "Timeout waiting for OAuth callback":
      return "The sign-in timed out; start again.";
    case "Bad request":
      return "The provider declined sign-in; start again.";
    case "Failed to exchange authorization code for tokens":
      return "The provider did not accept the sign-in; start again.";
    case "State code error":
      return "That address belongs to another sign-in attempt.";
    case "Authentication failed":
      return "The sign-in failed; start again.";
    case "Failed to save authentication tokens":
      return "The hub could not save the sign-in.";
    case "Credential saved to storage, but runtime did not adopt the new credential version":
      return "The running hub did not load the saved credential.";
    case "Credential saved to storage, but was not registered in active runtime":
      return "The saved credential is missing from the running hub.";
    default:
      return status === 200
        ? "The sign-in failed; start again."
        : `The hub refused (HTTP ${status})`;
  }
}

const REFUSED_KEY_MESSAGE =
  "The hub refused the management key. Update this hub's management key in mTalk.";
const MANUAL_RETRY_MESSAGE =
  "The hub refused this key. Update it or wait one minute before testing again.";
const refusedKey = (url: string, key: string) => JSON.stringify([url, key]);

export const normalizedHubUrl = (url: string) => {
  const base = new URL(url);
  // Users often paste the hub's web panel URL, which ends in management.html.
  base.pathname = base.pathname.replace(/(\/management\.html)?\/?$/i, "/");
  base.search = "";
  base.hash = "";
  return base.toString();
};

export const makeCliproxyApi = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const refused = new Map<string, number>();
  const verified = new Set<string>();
  const versions = new Map<string, string>();
  const locks = new Map<string, Semaphore.Semaphore>();
  const clearRefused = (url: string) => {
    if (!URL.parse(url)) return;
    const normalized = normalizedHubUrl(url);
    for (const key of refused.keys()) if (JSON.parse(key)[0] === normalized) refused.delete(key);
    for (const key of verified) if (JSON.parse(key)[0] === normalized) verified.delete(key);
  };
  const targetedRecovery = (version: string | undefined) => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version ?? "");
    if (!match) return false;
    const [major, minor, patch] = match.slice(1).map(Number);
    return major! > 8 || (major === 8 && (minor! > 0 || patch! >= 48));
  };

  const management = Effect.fn("CliproxyApi.management")(function* (
    hub: CliproxyHub,
    path: string,
    body?: unknown,
    options?: {
      readonly method?: "GET" | "POST" | "PATCH" | "DELETE";
      readonly v8?: boolean;
      readonly accounts?: boolean;
      readonly probe?: boolean;
      readonly manualTest?: boolean;
    },
  ) {
    const url = yield* Effect.try({
      try: () => {
        const base = new URL(normalizedHubUrl(hub.url));
        if (!/^https?:$/.test(base.protocol) || base.username || base.password)
          throw new Error("Invalid hub URL");
        return new URL(`${options?.v8 ? "v8" : "v0"}/management/${path}`, base).toString();
      },
      catch: () => new UsageLimitSourceError({ detail: "The hub URL is not valid." }),
    });
    const cacheKey = refusedKey(normalizedHubUrl(hub.url), hub.managementKey);
    let lock = locks.get(cacheKey);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(cacheKey, lock);
    }
    const execute = Effect.gen(function* () {
      const retryAt = refused.get(cacheKey);
      if (retryAt !== undefined) {
        if (!options?.manualTest)
          return yield* new UsageLimitSourceError({ detail: REFUSED_KEY_MESSAGE });
        const now = yield* Clock.currentTimeMillis;
        if (now < retryAt)
          return yield* new UsageLimitSourceError({ detail: MANUAL_RETRY_MESSAGE });
        // A transport error on a manual retry must not unlock automatic polling.
        refused.set(cacheKey, now + 60_000);
      }
      const request = HttpClientRequest.make(
        options?.method ?? (body === undefined ? "GET" : "POST"),
      )(url).pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${hub.managementKey}`));
      const response = yield* client
        .execute(
          body === undefined ? request : request.pipe(HttpClientRequest.bodyJsonUnsafe(body)),
        )
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.flatMap(
            Effect.fnUntraced(function* (response) {
              const version = response.headers["x-cpa-version"] ?? "";
              if (!echoesUsageCredential(version, hub.managementKey))
                versions.set(normalizedHubUrl(hub.url), version);
              if (response.status === 401) {
                refused.set(cacheKey, (yield* Clock.currentTimeMillis) + 60_000);
                verified.delete(cacheKey);
                return yield* new UsageLimitSourceError({
                  detail: options?.manualTest ? MANUAL_RETRY_MESSAGE : REFUSED_KEY_MESSAGE,
                });
              }
              if (options?.probe && response.status === 404) return undefined;
              if (response.status >= 200 && response.status < 300) {
                const payload = yield* response.json;
                if (echoesUsageCredential(payload, hub.managementKey))
                  return yield* new UsageLimitSourceError({
                    detail:
                      "The hub response contains the management key. Check the hub or use a unique random key.",
                  });
                if (options?.manualTest) refused.delete(cacheKey);
                verified.add(cacheKey);
                return payload;
              }
              if (!options?.accounts)
                return yield* HttpClientResponse.filterStatusOk(response).pipe(
                  Effect.flatMap((value) => value.json),
                );
              const payload = yield* response.json.pipe(Effect.orElseSucceed(() => undefined));
              return yield* new UsageLimitSourceError({
                detail: safeHubAccountError(payload, response.status),
              });
            }),
          ),
          Effect.timeout("15 seconds"),
          Effect.mapError((error) =>
            isUsageLimitSourceError(error)
              ? error
              : new UsageLimitSourceError({ detail: describeManagementFailure(error) }),
          ),
        );
      return response;
    });
    if (verified.has(cacheKey)) return yield* execute;
    const result = yield* Effect.gen(function* () {
      // Release the lock before sending requests whose key a preceding caller verified.
      if (verified.has(cacheKey)) return Option.none();
      return Option.some(yield* execute);
    }).pipe(lock.withPermits(1));
    return Option.isSome(result) ? result.value : yield* execute;
  });

  const authFiles = Effect.fn("CliproxyApi.authFiles")(function* (
    hub: CliproxyHub,
    manualTest = false,
  ) {
    const response = yield* management(hub, "auth-files", undefined, { manualTest });
    return (yield* decodeAuthFiles(response)).files;
  });

  /** Each account's routing cooldowns; null when the hub does not report them for it. */
  const cooldowns = Effect.fn("CliproxyApi.cooldowns")(function* (hub: CliproxyHub) {
    const { files } = yield* decodeAuthFileCooldowns(yield* management(hub, "auth-files"));
    return new Map(files.map((file) => [file.id, file.cooldowns ?? null] as const));
  });

  // Older hubs lack this endpoint; the account then counts for every model of its driver.
  const routedModels = Effect.fn("CliproxyApi.routedModels")(function* (
    hub: CliproxyHub,
    account: AuthFile,
  ) {
    const response = yield* management(
      hub,
      `auth-files/models?name=${encodeURIComponent(account.id)}`,
    );
    return (yield* decodeAuthFileModels(response)).models.flatMap(({ id }) =>
      id.trim() ? [id.trim()] : [],
    );
  });

  const apiCall = Effect.fn("CliproxyApi.apiCall")(function* (
    hub: CliproxyHub,
    account: AuthFile,
    header: Record<string, string>,
    url: string,
    data?: unknown,
    onError?: (text: string) => void,
  ) {
    const raw = yield* management(hub, "api-call", {
      auth_index: account.auth_index,
      method: data === undefined ? "GET" : "POST",
      url,
      header,
      ...(data === undefined ? {} : { data: yield* encodeJson(data) }),
    });
    const response = yield* decodeApiResponse(raw);
    if (response.status_code < 200 || response.status_code >= 300) {
      const text = providerErrorText(response.body);
      if (text) onError?.(`HTTP ${response.status_code}\n${text}`);
      return yield* new UsageLimitSourceError({
        detail: `The provider refused the hub request (HTTP ${response.status_code}).`,
      });
    }
    return response.body;
  });

  const readAccount = Effect.fn("CliproxyApi.readAccount")(function* (
    hub: CliproxyHub,
    account: AuthFile,
    provider: HubProvider,
  ) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    let errorText: string | undefined;
    const call: HubCall = (url, data) =>
      apiCall(hub, account, provider.header(account), url, data, (text) => {
        if (url !== CREDIT_URL) errorText = text;
      });
    const reading = yield* provider.read({ account, call, checkedAt }).pipe(
      Effect.catch((error) =>
        Effect.succeed({
          ...listedIdentity(account),
          usageLimits: makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            // Source-error details are already credential-free (status codes only).
            message: isUsageLimitSourceError(error)
              ? error.detail
              : "The hub could not read this account's usage.",
          }),
        }),
      ),
    );
    return { reading: { id: account.id, driver: provider.driver, ...reading }, errorText };
  });

  const capabilitiesCache = new Map<
    string,
    { readonly capabilities: HubAccountCapabilities; readonly expiresAt: number }
  >();
  const capabilityCacheKey = (hub: CliproxyHub, account: AuthFile) =>
    [
      normalizedHubUrl(hub.url),
      account.id,
      account.provider,
      account.auth_index,
      account.email?.trim().toLowerCase() ?? "",
      account.id_token?.chatgpt_account_id?.trim() ?? "",
      typeof account.created_at === "string" ? account.created_at.trim() : "",
    ].join("\0");
  const cachedCapabilities = (
    hub: CliproxyHub,
    account: AuthFile,
    nowMs: number,
  ): HubAccountCapabilities | undefined => {
    const key = capabilityCacheKey(hub, account);
    const entry = capabilitiesCache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= nowMs) {
      capabilitiesCache.delete(key);
      return undefined;
    }
    return entry.capabilities;
  };
  const probeCapabilities = Effect.fn("CliproxyApi.probeCapabilities")(function* (
    hub: CliproxyHub,
    account: AuthFile,
    options?: { readonly force?: boolean },
  ): Effect.fn.Return<HubAccountCapabilities | undefined> {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (!options?.force) {
      const existing = cachedCapabilities(hub, account, nowMs);
      if (existing) return existing;
    }
    const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    let capabilities: HubAccountCapabilities | undefined;
    if (account.provider === "codex") {
      const raw = yield* apiCall(
        hub,
        account,
        CODEX_HUB.header(account),
        CODEX_MODELS_CATALOG_URL,
      ).pipe(
        Effect.flatMap(decodeCodexModelsCatalog),
        Effect.timeoutOption("10 seconds"),
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      if (raw) {
        const listed = raw.models.filter(
          (model) => !model.visibility || model.visibility === "list",
        );
        const eligibleModels = listed.length > 0 ? listed : raw.models;
        const modelSlugs = [...new Set(eligibleModels.map((model) => model.slug))];
        const speedTiers = [
          ...new Set(
            eligibleModels.flatMap((model) => [
              ...(model.additional_speed_tiers ?? []),
              ...(model.service_tiers?.map((tier) => tier.id) ?? []),
            ]),
          ),
        ];
        const cyberAccess = [
          ...new Set(
            eligibleModels.flatMap((model) => model.available_access_programs?.cyber ?? []),
          ),
        ];
        const daybreakValues = eligibleModels.flatMap((model) => {
          const val = model.available_access_programs?.daybreak_availability?.trim();
          return val ? [val] : [];
        });
        const daybreak =
          daybreakValues.find(
            (val) => val !== "unavailable_for_model" && val !== "enrollment_required",
          ) ?? daybreakValues[0];
        capabilities = {
          checkedAt,
          models: modelSlugs,
          ...(speedTiers.length > 0 ? { speedTiers } : {}),
          ...(cyberAccess.length > 0 ? { cyberAccess } : {}),
          ...(daybreak ? { daybreak } : {}),
        };
      }
    } else if (account.provider === "claude") {
      const listed = yield* routedModels(hub, account).pipe(
        Effect.timeoutOption("5 seconds"),
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      if (listed !== undefined) {
        capabilities = { checkedAt, models: [...new Set(listed)] };
      }
    }
    if (capabilities) {
      capabilitiesCache.set(capabilityCacheKey(hub, account), {
        capabilities,
        expiresAt: nowMs + CAPABILITIES_CACHE_TTL_MS,
      });
    }
    return capabilities;
  });

  const readAccounts = Effect.fn("CliproxyApi.readAccounts")(function* (
    hub: CliproxyHub,
    manualTest = false,
  ): Effect.fn.Return<
    {
      readonly accounts: ReadonlyArray<UsageLimitSourceAccount>;
      readonly unreadProviders: ReadonlyArray<string>;
      readonly hubAccountStates: ReadonlyArray<UsageHubAccountState>;
    },
    UsageLimitSourceError
  > {
    const accounts = yield* authFiles(hub, manualTest).pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({ detail: "The hub could not list accounts." }),
      ),
    );
    const readable = accounts.flatMap((account) => {
      const provider = HUB_PROVIDERS.get(account.provider);
      return provider && !account.disabled ? [{ account, provider }] : [];
    });
    const unreadProviders = [
      ...new Set(
        accounts.flatMap((account) =>
          account.disabled || HUB_PROVIDERS.has(account.provider) || !account.provider.trim()
            ? []
            : [account.provider.trim()],
        ),
      ),
    ].toSorted();
    // Model lists are optional, so their lookups run apart from the quota reads and stop at one
    // short deadline; a slow lookup must not push a refresh past its budget.
    const [readings, models] = yield* Effect.all(
      [
        Effect.forEach(readable, ({ account, provider }) => readAccount(hub, account, provider), {
          concurrency: 16,
        }),
        Effect.forEach(
          readable,
          ({ account }) =>
            routedModels(hub, account).pipe(
              Effect.timeoutOption("2 seconds"),
              Effect.orElseSucceed(() => Option.none()),
            ),
          { concurrency: "unbounded" },
        ),
      ],
      { concurrency: 2 },
    );
    const stateNow = DateTime.toEpochMillis(yield* DateTime.now);
    const checkedAtIso = DateTime.formatIso(DateTime.makeUnsafe(stateNow));
    return {
      hubAccountStates: accounts.flatMap((account) => {
        const state = hubAccountState(account, stateNow);
        if (!state) return [];
        const readIndex = readings.findIndex((entry) => entry.reading.id === account.id);
        const read = readIndex >= 0 ? readings[readIndex] : undefined;
        const listedModels =
          readIndex >= 0 ? Option.getOrUndefined(models[readIndex] ?? Option.none()) : undefined;
        const cached = cachedCapabilities(hub, account, stateNow);
        let capabilities: HubAccountCapabilities | undefined;
        if (account.provider === "claude" && listedModels !== undefined) {
          if (listedModels.length > 0) {
            capabilities = { checkedAt: checkedAtIso, models: [...new Set(listedModels)] };
            capabilitiesCache.set(capabilityCacheKey(hub, account), {
              capabilities,
              expiresAt: stateNow + CAPABILITIES_CACHE_TTL_MS,
            });
          } else {
            capabilitiesCache.delete(capabilityCacheKey(hub, account));
            capabilities = undefined;
          }
        } else {
          capabilities =
            cached ??
            (listedModels && listedModels.length > 0
              ? { checkedAt: checkedAtIso, models: [...new Set(listedModels)] }
              : undefined);
        }
        return [
          {
            ...state,
            ...(capabilities ? { capabilities } : {}),
            ...(read?.errorText ? { errorText: read.errorText } : {}),
          },
        ];
      }),
      accounts: readings.map(({ reading }, index) => {
        const listed = models[index];
        return listed && Option.isSome(listed) ? { ...reading, models: listed.value } : reading;
      }),
      unreadProviders,
    };
  });

  const consume = Effect.fn("CliproxyApi.consume")(function* (
    hub: CliproxyHub,
    accountId: string,
    creditId: string,
  ): Effect.fn.Return<ProviderConsumeResetCreditResult, UsageLimitSourceError> {
    const operation = Effect.gen(function* () {
      const account = (yield* authFiles(hub)).find((account) => account.id === accountId);
      if (!account || account.disabled || account.provider !== "codex") {
        return yield* new UsageLimitSourceError({
          detail: "The Codex hub account is missing or disabled.",
        });
      }
      const body = yield* apiCall(
        hub,
        account,
        CODEX_HUB.header(account),
        `${CREDIT_URL}/consume`,
        {
          redeem_request_id: yield* creditRedeemRequestId(
            account.id_token?.chatgpt_account_id ?? account.id,
            creditId,
          ).pipe(Effect.provideService(Digest.Digest, digest)),
          credit_id: creditId,
        },
      );
      const response = yield* decodeConsumeResponse(body);
      const outcome = (
        {
          reset: "reset",
          nothing_to_reset: "nothingToReset",
          no_credit: "noCredit",
          already_redeemed: "alreadyRedeemed",
        } as const
      )[response.code];
      if (outcome !== "reset" && outcome !== "alreadyRedeemed") return { outcome };
      const cleared = yield* management(hub, "reset-quota", {
        auth_index: account.auth_index,
      }).pipe(Effect.result);
      return {
        outcome,
        ...(cleared._tag === "Failure"
          ? {
              warning:
                "Credit redeemed, but the hub cooldown could not be cleared. Routing may resume after its cooldown expires.",
            }
          : {}),
      } as const;
    });
    return yield* operation.pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({
              detail: "The hub returned an unexpected reset-credit response.",
            }),
      ),
    );
  });
  const accountFiles = Effect.fn("CliproxyApi.accountFiles")(function* (hub: CliproxyHub) {
    const v8 = yield* management(hub, "credentials", undefined, {
      v8: true,
      accounts: true,
      probe: true,
    });
    const files = yield* decodeAuthFiles(
      v8 === undefined ? yield* management(hub, "auth-files", undefined, { accounts: true }) : v8,
    ).pipe(
      Effect.tapError((cause) => Effect.logError("Could not decode hub accounts", { cause })),
      Effect.mapError(
        () => new UsageLimitSourceError({ detail: "The hub could not list accounts." }),
      ),
    );
    return {
      files: files.files,
      v8: v8 !== undefined,
      targetedRecovery:
        v8 !== undefined && targetedRecovery(versions.get(normalizedHubUrl(hub.url))),
    };
  });
  const setDisabled = (hub: CliproxyHub, name: string, disabled: boolean, v8: boolean) =>
    management(
      hub,
      v8 ? "credentials/status" : "auth-files/status",
      { name, disabled },
      { method: "PATCH", v8, accounts: true },
    );
  const setAccountFields = (
    hub: CliproxyHub,
    name: string,
    fields: {
      readonly priority?: number | undefined;
      readonly excluded_models?: readonly string[] | null | undefined;
    },
  ) =>
    management(
      hub,
      "auth-files/fields",
      {
        name,
        ...(fields.priority !== undefined ? { priority: fields.priority } : {}),
        ...(fields.excluded_models !== undefined
          ? { excluded_models: fields.excluded_models }
          : {}),
      },
      { method: "PATCH", accounts: true },
    );
  const remove = (hub: CliproxyHub, name: string, v8: boolean) =>
    management(
      hub,
      `${v8 ? "credentials" : "auth-files"}?name=${encodeURIComponent(name)}`,
      undefined,
      { method: "DELETE", v8, accounts: true },
    );
  const clearCooldown = (hub: CliproxyHub, authIndex: string, v8: boolean) =>
    management(
      hub,
      v8 ? "routing/cooldown/reset" : "reset-quota",
      { auth_index: authIndex },
      { v8, accounts: true },
    );
  const startSignIn = (
    hub: CliproxyHub,
    provider: "claude" | "codex",
    v8: boolean,
    webui: boolean,
    name?: string,
  ) =>
    management(
      hub,
      v8
        ? "oauth/auth-url"
        : `${provider === "claude" ? "anthropic" : "codex"}-auth-url?is_webui=${webui}`,
      v8 ? { provider, is_webui: webui, ...(name ? { name } : {}) } : undefined,
      { v8, accounts: true },
    );
  const signInStatus = (hub: CliproxyHub, state: string, v8: boolean) =>
    management(
      hub,
      `${v8 ? "oauth/status" : "get-auth-status"}?state=${encodeURIComponent(state)}`,
      undefined,
      { v8, accounts: true },
    );
  const cancelSignIn = (hub: CliproxyHub, state: string, v8: boolean) =>
    management(
      hub,
      `${v8 ? "oauth/session" : "oauth-session"}?state=${encodeURIComponent(state)}`,
      undefined,
      { method: "DELETE", v8, accounts: true },
    );
  const submitCallback = (hub: CliproxyHub, provider: string, redirectUrl: string, v8: boolean) =>
    management(
      hub,
      v8 ? "oauth/callback" : "oauth-callback",
      { provider, redirect_url: redirectUrl },
      { v8, accounts: true },
    );
  return {
    clearRefused,
    authFiles,
    readAccounts,
    cachedCapabilities,
    probeCapabilities,
    consume,
    cooldowns,
    accountFiles,
    setDisabled,
    setAccountFields,
    remove,
    clearCooldown,
    startSignIn,
    signInStatus,
    cancelSignIn,
    submitCallback,
  };
});
