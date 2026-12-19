import * as Struct from "effect/Struct";
import * as Schema from "effect/Schema";
import { PositiveInt, ProjectId } from "../baseSchemas.ts";
import { ServerSettingsPatch } from "../settings.ts";
import { KeybindingsConfig } from "../keybindings.ts";
import { VeloProfileConfigureInput } from "./remote.ts";

export const VELO_APP_PROJECT_ID = ProjectId.make("mtalk:your-app");
export const VELO_APP_PROJECT_TITLE = "Your Velo App";
export const VELO_APP_COMMAND_ROUTE = "/api/velo/app/command" as const;
export const VELO_APP_WS_METHODS = {
  veloConfigRead: "velo.config.read",
  veloConfigSchema: "velo.config.schema",
  veloConfigUpdate: "velo.config.update",
  veloConfigConfirm: "velo.config.confirm",
  veloConfigChanges: "velo.config.changes",
  veloConfigRevert: "velo.config.revert",
  veloDocsSearch: "velo.docs.search",
  veloAppProject: "velo.app.project",
} as const;
export const VeloConfigScope = Schema.Literals([
  "serverSettings",
  "keybindings",
  "mcpServers",
  "fleetProfile",
]);
export type VeloConfigScope = typeof VeloConfigScope.Type;
export const VeloSafetyTier = Schema.Literals(["tier1", "tier2", "tier3"]);
export type VeloSafetyTier = typeof VeloSafetyTier.Type;
export const VeloConfigSchemas = {
  serverSettings: ServerSettingsPatch.mapFields(
    Struct.omit([
      "setModelFavorites",
      "setModelsHidden",
      "setProviderModelOrder",
      "migrateModelPreferences",
      "mtalkUsageOwnAgySignIn",
      "mtalkHubRoutingPaused",
      "mtalkHubRoutingLocalPolicy",
      "mtalkReviewGateRepository",
    ]),
  ),
  keybindings: KeybindingsConfig,
  mcpServers: ServerSettingsPatch.fields.mcpServers,
  fleetProfile: VeloProfileConfigureInput,
};
export const VeloConfigReadInput = Schema.Struct({
  scope: VeloConfigScope,
  path: Schema.optionalKey(Schema.String),
});
export const VeloConfigSchemaInput = Schema.Struct({
  scope: Schema.optionalKey(VeloConfigScope),
  path: Schema.optionalKey(Schema.String),
});
export const VeloConfigReadResult = Schema.Struct({
  scope: VeloConfigScope,
  value: Schema.Unknown,
});
export const VeloConfigSchemaResult = Schema.Struct({
  schemas: Schema.Record(Schema.String, Schema.Unknown),
});
export const VeloConfigUpdateInput = Schema.Struct({
  ...VeloConfigReadInput.fields,
  value: Schema.Unknown,
  validateOnly: Schema.optionalKey(Schema.Boolean),
});
export type VeloConfigUpdateInput = typeof VeloConfigUpdateInput.Type;
export const VeloConfigDiff = Schema.Struct({
  scope: VeloConfigScope,
  path: Schema.String,
  before: Schema.Unknown,
  after: Schema.Unknown,
  beforeExists: Schema.Boolean,
  afterExists: Schema.Boolean,
});
export type VeloConfigDiff = typeof VeloConfigDiff.Type;
export const VeloPendingChange = Schema.Struct({
  pendingId: Schema.String,
  confirmationToken: Schema.optionalKey(Schema.String),
  diff: VeloConfigDiff,
  actor: Schema.String,
  expiresAt: Schema.String,
});
export type VeloPendingChange = typeof VeloPendingChange.Type;
export const VeloConfigChange = Schema.Struct({
  changeId: Schema.String,
  diff: VeloConfigDiff,
  tier: VeloSafetyTier,
  actor: Schema.String,
  appliedAt: Schema.String,
  revertedAt: Schema.NullOr(Schema.String),
  revertsChangeId: Schema.optionalKey(Schema.String),
});
export type VeloConfigChange = typeof VeloConfigChange.Type;
export const VeloConfigUpdateResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("applied"),
    change: VeloConfigChange,
    fleetScope: Schema.optionalKey(Schema.Literals(["fleet", "local-override", "local"])),
    note: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ status: Schema.Literal("pending"), pending: VeloPendingChange }),
  Schema.Struct({ status: Schema.Literal("valid"), tier: VeloSafetyTier, diff: VeloConfigDiff }),
]);
export type VeloConfigUpdateResult = typeof VeloConfigUpdateResult.Type;
export const VeloConfigConfirmInput = Schema.Struct({
  pendingId: Schema.String,
  confirmationToken: Schema.String,
});
export const VeloConfigRevertInput = Schema.Struct({ changeId: Schema.String });
/** The server keeps 30 days of changes and lists the latest 50 unless asked for up to 200. */
export const VELO_CONFIG_CHANGES_DEFAULT_LIMIT = 50;
export const VELO_CONFIG_CHANGES_MAX_LIMIT = 200;
export const VeloConfigChangesInput = Schema.Struct({
  limit: Schema.optionalKey(
    PositiveInt.check(Schema.isLessThanOrEqualTo(VELO_CONFIG_CHANGES_MAX_LIMIT)),
  ),
});
export const VeloConfigChangesResult = Schema.Struct({
  changes: Schema.Array(VeloConfigChange),
  pending: Schema.Array(VeloPendingChange),
});
export const VeloDocsSearchInput = Schema.Struct({ query: Schema.optionalKey(Schema.String) });
export const VeloDocsSearchResult = Schema.Struct({
  matches: Schema.Array(Schema.Struct({ path: Schema.String, text: Schema.String })),
});
export const VeloAppProjectInfo = Schema.Struct({
  projectId: ProjectId,
  title: Schema.String,
  workspaceRoot: Schema.String,
});
export class VeloConfigError extends Schema.TaggedError<VeloConfigError>()("VeloConfigError", {
  code: Schema.Literals(["forbidden", "secret", "invalid", "conflict", "unavailable", "storage"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
