import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { IsoDateTime, TrimmedNonEmptyString } from "../../baseSchemas.ts";
import { UsageLimitSourceId } from "../../usageLimitSourceId.ts";

export const MAX_HUB_ROUTING_PATTERN_LENGTH = 200;

export type HubRoutingPatternError =
  | "too_long"
  | "unclosed_regex"
  | "empty_regex"
  | "unsupported_flags"
  | "unsafe_regex"
  | "invalid_regex";

/** Rejects backreferences, lookarounds, nested quantifiers, quantified alternations, and >2 unbounded quantifiers. */
function isUnsafeRegexBody(source: string): boolean {
  let inCharClass = false;
  let unboundedQuantifiers = 0;
  const groupStack: { quantified: boolean; alternation: boolean }[] = [
    { quantified: false, alternation: false },
  ];
  const readQuantifier = (index: number): { readonly end: number; readonly unbounded: boolean } => {
    const ch = source[index];
    if (ch === "*" || ch === "+") {
      return { end: source[index + 1] === "?" ? index + 2 : index + 1, unbounded: true };
    }
    if (ch === "?") {
      return { end: source[index + 1] === "?" ? index + 2 : index + 1, unbounded: false };
    }
    if (ch === "{") {
      const close = source.indexOf("}", index + 1);
      if (close > index + 1) {
        const inner = source.slice(index + 1, close);
        if (/^\d+(,\d*)?$/.test(inner)) {
          const comma = inner.indexOf(",");
          const unbounded = comma !== -1 && comma === inner.length - 1;
          return {
            end: source[close + 1] === "?" ? close + 2 : close + 1,
            unbounded,
          };
        }
      }
    }
    return { end: index, unbounded: false };
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (ch === "\\") {
      const next = source[i + 1];
      if (!next) return false;
      if (!inCharClass && ((next >= "1" && next <= "9") || next === "k")) {
        return true;
      }
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      continue;
    }
    if (ch === "|") {
      groupStack[groupStack.length - 1]!.alternation = true;
      continue;
    }
    if (ch === "(") {
      if (source[i + 1] === "?") {
        const after = source[i + 2];
        if (after === "=" || after === "!") return true;
        if (after === "<") {
          const next = source[i + 3];
          if (next === "=" || next === "!") return true;
          // Named capturing group (?<name>...): advance past `>` so `?` is not misread as a quantifier.
          const closeName = source.indexOf(">", i + 3);
          if (closeName > i + 3) {
            groupStack.push({ quantified: false, alternation: false });
            i = closeName;
            continue;
          }
          return true;
        }
        if (after === ":") {
          // Non-capturing group (?:...): advance past `:` so `?` is not misread as a quantifier.
          groupStack.push({ quantified: false, alternation: false });
          i += 2;
          continue;
        }
        return true;
      }
      groupStack.push({ quantified: false, alternation: false });
      continue;
    }
    if (ch === ")") {
      const frame =
        groupStack.length > 1 ? groupStack.pop()! : { quantified: false, alternation: false };
      const quant = readQuantifier(i + 1);
      const groupHasQuantifier = quant.end > i + 1;
      if (groupHasQuantifier && (frame.quantified || frame.alternation)) {
        return true;
      }
      if (quant.unbounded) {
        unboundedQuantifiers += 1;
        if (unboundedQuantifiers > 2) return true;
      }
      if (groupHasQuantifier || frame.quantified) {
        groupStack[groupStack.length - 1]!.quantified = true;
      }
      if (frame.alternation) {
        groupStack[groupStack.length - 1]!.alternation = true;
      }
      if (groupHasQuantifier) {
        i = quant.end - 1;
      }
      continue;
    }
    const quant = readQuantifier(i);
    if (quant.end > i) {
      if (quant.unbounded) {
        unboundedQuantifiers += 1;
        if (unboundedQuantifiers > 2) return true;
      }
      groupStack[groupStack.length - 1]!.quantified = true;
      i = quant.end - 1;
    }
  }
  return false;
}

export function parseHubRoutingRegex(
  rawPattern: string,
):
  | { readonly regex: RegExp; readonly source: string }
  | { readonly error: HubRoutingPatternError }
  | null {
  const pattern = rawPattern.trim();
  if (pattern.length > MAX_HUB_ROUTING_PATTERN_LENGTH) {
    return { error: "too_long" };
  }
  if (!pattern.startsWith("/")) return null;
  const lastSlash = pattern.lastIndexOf("/");
  if (lastSlash <= 0) {
    return { error: "unclosed_regex" };
  }
  const source = pattern.slice(1, lastSlash);
  const flags = pattern.slice(lastSlash + 1);
  if (!source) {
    return { error: "empty_regex" };
  }
  if (!/^[i]?$/.test(flags)) {
    return { error: "unsupported_flags" };
  }
  if (isUnsafeRegexBody(source)) {
    return { error: "unsafe_regex" };
  }
  try {
    return { regex: new RegExp(source, flags), source };
  } catch {
    return { error: "invalid_regex" };
  }
}

export function validateHubRoutingPattern(rawPattern: string): HubRoutingPatternError | null {
  const parsed = parseHubRoutingRegex(rawPattern);
  if (parsed && "error" in parsed) return parsed.error;
  return null;
}

export const HubRoutingProvider = Schema.Literals(["claude", "codex"]);
export type HubRoutingProvider = typeof HubRoutingProvider.Type;

export const HubRoutingPattern = TrimmedNonEmptyString.check(
  Schema.isMaxLength(MAX_HUB_ROUTING_PATTERN_LENGTH),
);

export const HubRoutingWritePattern = HubRoutingPattern.check(
  Schema.makeFilter((value) => validateHubRoutingPattern(value) === null, {
    expected: "a valid glob or safe /regex/ routing pattern",
  }),
);

export const HubRoutingTiers = Schema.Struct({
  claude: Schema.Array(HubRoutingPattern).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  codex: Schema.Array(HubRoutingPattern).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type HubRoutingTiers = typeof HubRoutingTiers.Type;

const percentage = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }));
export const HubRoutingRules = Schema.Struct({
  reserveAt: percentage,
  claudeOutAt: percentage,
  codexOutAt: percentage,
  excludedModels: Schema.Array(
    TrimmedNonEmptyString.check(Schema.isMaxLength(120), Schema.isPattern(/^[a-zA-Z0-9.*_?/-]+$/)),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
}).check(
  Schema.makeFilter(
    (rules) =>
      rules.reserveAt < rules.claudeOutAt &&
      rules.excludedModels.every((pattern) => /[a-z0-9]/i.test(pattern)),
    { expected: "a reserve threshold below the Claude limit and specific model patterns" },
  ),
);
export type HubRoutingRules = typeof HubRoutingRules.Type;
export const LEGACY_HUB_ROUTING_RULES: HubRoutingRules = {
  reserveAt: 75,
  claudeOutAt: 100,
  codexOutAt: 99,
  excludedModels: ["*haiku*", "*opus*", "*sonnet*"],
};

export const HubRoutingPolicy = Schema.Struct({
  version: Schema.Literal(1),
  enabled: Schema.Boolean,
  tiers: HubRoutingTiers,
  rules: Schema.optionalKey(HubRoutingRules),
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
  rules: { ...LEGACY_HUB_ROUTING_RULES, codexOutAt: 100 },
  fableReserve: false,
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

export const HubRoutingWriteTiers = Schema.Struct({
  claude: Schema.Array(HubRoutingWritePattern).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  codex: Schema.Array(HubRoutingWritePattern).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});

export const HubRoutingWritePolicy = Schema.Struct({
  version: Schema.Literal(1),
  enabled: Schema.Boolean,
  tiers: HubRoutingWriteTiers,
  rules: Schema.optionalKey(HubRoutingRules),
  fableReserve: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  savedAt: IsoDateTime.check(
    Schema.makeFilter((value) => Number.isFinite(Date.parse(value)), { expected: "a finite date" }),
  ),
});

export const HubRoutingSaveInput = Schema.Struct({
  enabled: Schema.Boolean,
  tiers: Schema.Struct({
    claude: Schema.Array(HubRoutingWritePattern),
    codex: Schema.Array(HubRoutingWritePattern),
  }),
  rules: Schema.optionalKey(HubRoutingRules),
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
