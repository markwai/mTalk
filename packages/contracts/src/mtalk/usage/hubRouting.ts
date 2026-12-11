import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { IsoDateTime, TrimmedNonEmptyString } from "../../baseSchemas.ts";
import { UsageLimitSourceId } from "../../usageLimitSourceId.ts";

export const HubRoutingProvider = Schema.Literals(["claude", "codex"]);
export type HubRoutingProvider = typeof HubRoutingProvider.Type;

export const HubRoutingPattern = TrimmedNonEmptyString.check(Schema.isMaxLength(200));

export const HubRoutingTiers = Schema.Struct({
  claude: Schema.Array(HubRoutingPattern).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  codex: Schema.Array(HubRoutingPattern).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type HubRoutingTiers = typeof HubRoutingTiers.Type;

export const HubRoutingPolicy = Schema.Struct({
  version: Schema.Literal(1),
  enabled: Schema.Boolean,
  tiers: HubRoutingTiers,
  fableReserve: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  savedAt: IsoDateTime.check(
    Schema.makeFilter((value) => Number.isFinite(Date.parse(value)), { expected: "a finite date" }),
  ),
});
export type HubRoutingPolicy = typeof HubRoutingPolicy.Type;
export const decodeHubRoutingPolicy = Schema.decodeUnknownOption(HubRoutingPolicy);

export const DEFAULT_HUB_ROUTING_POLICY: HubRoutingPolicy = {
  version: 1,
  enabled: false,
  tiers: { claude: [], codex: [] },
  fableReserve: true,
  savedAt: "1970-01-01T00:00:00.000Z",
};

export const HubRoutingAccountStatus = Schema.Struct({
  id: Schema.String,
  provider: HubRoutingProvider,
  priority: Schema.Number,
  matchedTier: Schema.optional(Schema.String),
  tierIndex: Schema.Number,
  keptForFable: Schema.Boolean,
  exhausted: Schema.Boolean,
});
export type HubRoutingAccountStatus = typeof HubRoutingAccountStatus.Type;

export const HubRoutingSourceReason = Schema.Literals([
  "remote",
  "ownership-unverified",
  "paused",
  "disabled",
  "dev-server",
  "policy-disabled",
  "duplicate",
]);
export type HubRoutingSourceReason = typeof HubRoutingSourceReason.Type;

export const HubRoutingSourceStatus = Schema.Struct({
  sourceId: UsageLimitSourceId,
  label: Schema.String,
  url: Schema.String,
  eligible: Schema.Boolean,
  reason: Schema.optional(HubRoutingSourceReason),
  lastRunAt: Schema.optional(IsoDateTime),
  appliedPolicySavedAt: Schema.optional(IsoDateTime),
  lastError: Schema.optional(Schema.String),
  warnings: Schema.Array(Schema.String),
  accounts: Schema.Array(HubRoutingAccountStatus),
});
export type HubRoutingSourceStatus = typeof HubRoutingSourceStatus.Type;

export const HubRoutingSnapshot = Schema.Struct({
  policy: HubRoutingPolicy,
  source: Schema.Literals(["fleet", "local", "default"]),
  fleetConnected: Schema.Boolean,
  writable: Schema.Boolean,
  paused: Schema.Boolean,
  devServerBlocked: Schema.Boolean,
  hubs: Schema.Array(HubRoutingSourceStatus),
});
export type HubRoutingSnapshot = typeof HubRoutingSnapshot.Type;

export const HubRoutingSaveInput = Schema.Struct({
  enabled: Schema.Boolean,
  tiers: Schema.Struct({
    claude: Schema.Array(HubRoutingPattern),
    codex: Schema.Array(HubRoutingPattern),
  }),
  fableReserve: Schema.Boolean,
});
export type HubRoutingSaveInput = typeof HubRoutingSaveInput.Type;

export const HubRoutingRunInput = Schema.Struct({
  sourceId: Schema.optionalKey(UsageLimitSourceId),
});
export type HubRoutingRunInput = typeof HubRoutingRunInput.Type;

export class HubRoutingError extends Schema.TaggedError<HubRoutingError>()("HubRoutingError", {
  message: Schema.String,
}) {}
