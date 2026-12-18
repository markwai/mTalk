import * as Schema from "effect/Schema";
import { IsoDateTime } from "../../baseSchemas.ts";
import { UsageLimitSourceId } from "../../usageLimitSourceId.ts";
import { HubAccountCapabilities, UsageHubAccountState } from "./contracts.ts";

export const HubAccount = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  provider: Schema.String,
  email: Schema.optional(Schema.String),
  workspaceId: Schema.optional(Schema.String),
  plan: Schema.optional(Schema.String),
  createdAt: Schema.optional(IsoDateTime),
  tag: Schema.optional(Schema.String),
  cooldownUntil: Schema.optional(IsoDateTime),
  readOnly: Schema.optional(Schema.Literals(["config", "unsupported"])),
  disabled: Schema.Boolean,
  configurable: Schema.Boolean,
  revision: Schema.String,
  state: Schema.optional(UsageHubAccountState),
  capabilities: Schema.optional(HubAccountCapabilities),
  error: Schema.optional(Schema.String),
});
export type HubAccount = typeof HubAccount.Type;
export const HubAccountsInput = Schema.Struct({ sourceId: UsageLimitSourceId });
export type HubAccountsInput = typeof HubAccountsInput.Type;
const fleetRef = Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)));
export const HubSignIn = Schema.Struct({
  id: Schema.String,
  provider: Schema.Literals(["claude", "codex"]),
  sourceId: UsageLimitSourceId,
  expiresAt: IsoDateTime,
  url: Schema.optional(Schema.String),
  targetId: Schema.optional(Schema.String),
  fleetRef,
});
export type HubSignIn = typeof HubSignIn.Type;
export const HubAccountsSnapshot = Schema.Struct({
  sourceId: UsageLimitSourceId,
  hubRevision: Schema.String,
  label: Schema.String,
  targetedRecovery: Schema.Boolean,
  notice: Schema.optional(Schema.String),
  waitingElsewhere: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      sourceId: UsageLimitSourceId,
      hubRevision: Schema.String,
      provider: Schema.String,
      label: Schema.String,
    }),
  ),
  accounts: Schema.Array(HubAccount),
  pending: Schema.Array(HubSignIn),
});
export type HubAccountsSnapshot = typeof HubAccountsSnapshot.Type;
const Source = { sourceId: UsageLimitSourceId, hubRevision: Schema.String };
const Account = { ...Source, accountId: Schema.String, revision: Schema.String };
const Session = { ...Source, sessionId: Schema.String };
export const HubAccountsCommand = Schema.Union([
  Schema.Struct({
    ...Source,
    action: Schema.Literal("start"),
    provider: Schema.Literals(["claude", "codex"]),
    target: Schema.optional(HubAccount),
    fleetRef,
  }),
  Schema.Struct({ ...Session, action: Schema.Literals(["status", "cancel"]) }),
  Schema.Struct({
    ...Session,
    action: Schema.Literal("callback"),
    redirectUrl: Schema.String.check(Schema.isMaxLength(8192)),
  }),
  Schema.Struct({ ...Account, action: Schema.Literal("setDisabled"), disabled: Schema.Boolean }),
  Schema.Struct({ ...Account, action: Schema.Literals(["remove", "clearCooldown"]) }),
  Schema.Struct({
    ...Source,
    action: Schema.Literal("probeCapabilities"),
    accountId: Schema.optional(Schema.String),
    provider: Schema.optional(Schema.Literals(["claude", "codex"])),
  }),
]);
export type HubAccountsCommand = typeof HubAccountsCommand.Type;
export const HubAccountsProbeSummary = Schema.Struct({
  checked: Schema.Number,
  failed: Schema.Number,
});
export type HubAccountsProbeSummary = typeof HubAccountsProbeSummary.Type;
export const HubAccountsResult = Schema.Struct({
  snapshot: HubAccountsSnapshot,
  message: Schema.optional(Schema.String),
  probeSummary: Schema.optional(HubAccountsProbeSummary),
});
export type HubAccountsResult = typeof HubAccountsResult.Type;
export class HubAccountsError extends Schema.TaggedError<HubAccountsError>()("HubAccountsError", {
  message: Schema.String,
  retryAfterSeconds: Schema.optional(Schema.Number),
}) {}
