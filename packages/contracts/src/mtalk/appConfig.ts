import * as Struct from "effect/Struct";
import * as Schema from "effect/Schema";
import { PositiveInt, ProjectId } from "../baseSchemas.ts";
import { ServerSettingsPatch, UsageLimitSourceConfig } from "../settings.ts";
import { UsageLimitSourceId } from "../usageLimitSourceId.ts";
import { KeybindingsConfig } from "../keybindings.ts";
import { MtalkProfileConfigureInput } from "./remote.ts";

export const MTALK_APP_PROJECT_ID = ProjectId.make("mtalk:your-app");
export const MTALK_APP_PROJECT_TITLE = "Your mTalk App";
export const MTALK_APP_WS_METHODS = {
  mtalkConfigRead: "mtalk.config.read",
  mtalkConfigSchema: "mtalk.config.schema",
  mtalkConfigUpdate: "mtalk.config.update",
  mtalkConfigConfirm: "mtalk.config.confirm",
  mtalkConfigChanges: "mtalk.config.changes",
  mtalkConfigRevert: "mtalk.config.revert",
  mtalkDocsSearch: "mtalk.docs.search",
  mtalkAppProject: "mtalk.app.project",
} as const;
export const MtalkConfigScope = Schema.Literals([
  "serverSettings",
  "keybindings",
  "mcpServers",
  "fleetProfile",
]);
export type MtalkConfigScope = typeof MtalkConfigScope.Type;
export const MtalkSafetyTier = Schema.Literals(["tier1", "tier2", "tier3"]);
export type MtalkSafetyTier = typeof MtalkSafetyTier.Type;
export const MtalkUsageSourceUpdate = UsageLimitSourceConfig.mapFields((fields) => ({
  ...fields,
  managementKey: Schema.optionalKey(
    Schema.Union([
      Schema.Literal(""),
      Schema.Struct({
        secretRef: Schema.String.check(Schema.isPattern(/^secret-ref:[0-9a-f]{32}$/)),
      }),
    ]),
  ),
}));
export type MtalkUsageSourceUpdate = typeof MtalkUsageSourceUpdate.Type;
export const MtalkConfigSchemas = {
  serverSettings: ServerSettingsPatch.mapFields(
    Struct.omit([
      "setModelFavorites",
      "setModelsHidden",
      "setProviderModelOrder",
      "migrateModelPreferences",
    ]),
  ).mapFields((fields) => ({
    ...fields,
    usageLimitSources: Schema.optionalKey(
      Schema.Record(UsageLimitSourceId, MtalkUsageSourceUpdate),
    ),
  })),
  keybindings: KeybindingsConfig,
  mcpServers: ServerSettingsPatch.fields.mcpServers,
  fleetProfile: MtalkProfileConfigureInput,
};
export const MtalkConfigReadInput = Schema.Struct({
  scope: MtalkConfigScope,
  path: Schema.optionalKey(Schema.String),
});
export const MtalkConfigSchemaInput = Schema.Struct({
  scope: Schema.optionalKey(MtalkConfigScope),
  path: Schema.optionalKey(Schema.String),
});
export const MtalkConfigReadResult = Schema.Struct({
  scope: MtalkConfigScope,
  value: Schema.Unknown,
});
export const MtalkConfigSchemaResult = Schema.Struct({
  schemas: Schema.Record(Schema.String, Schema.Unknown),
});
export const MtalkConfigUpdateInput = Schema.Struct({
  ...MtalkConfigReadInput.fields,
  value: Schema.Unknown,
  validateOnly: Schema.optionalKey(Schema.Boolean),
});
export type MtalkConfigUpdateInput = typeof MtalkConfigUpdateInput.Type;
export const MtalkConfigDiff = Schema.Struct({
  scope: MtalkConfigScope,
  path: Schema.String,
  before: Schema.Unknown,
  after: Schema.Unknown,
  beforeExists: Schema.Boolean,
  afterExists: Schema.Boolean,
});
export type MtalkConfigDiff = typeof MtalkConfigDiff.Type;
export const MtalkPendingChange = Schema.Struct({
  pendingId: Schema.String,
  confirmationToken: Schema.optionalKey(Schema.String),
  diff: MtalkConfigDiff,
  actor: Schema.String,
  expiresAt: Schema.String,
});
export type MtalkPendingChange = typeof MtalkPendingChange.Type;
export const MtalkConfigChange = Schema.Struct({
  changeId: Schema.String,
  diff: MtalkConfigDiff,
  tier: MtalkSafetyTier,
  actor: Schema.String,
  appliedAt: Schema.String,
  revertedAt: Schema.NullOr(Schema.String),
  revertsChangeId: Schema.optionalKey(Schema.String),
});
export type MtalkConfigChange = typeof MtalkConfigChange.Type;
export const MtalkConfigUpdateResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("applied"),
    change: MtalkConfigChange,
    fleetScope: Schema.optionalKey(Schema.Literals(["fleet", "local-override", "local"])),
    note: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ status: Schema.Literal("pending"), pending: MtalkPendingChange }),
  Schema.Struct({ status: Schema.Literal("valid"), tier: MtalkSafetyTier, diff: MtalkConfigDiff }),
]);
export type MtalkConfigUpdateResult = typeof MtalkConfigUpdateResult.Type;
export const MtalkConfigConfirmInput = Schema.Struct({
  pendingId: Schema.String,
  confirmationToken: Schema.String,
});
export const MtalkConfigRevertInput = Schema.Struct({ changeId: Schema.String });
/** The server keeps 30 days of changes and lists the latest 50 unless asked for up to 200. */
export const MTALK_CONFIG_CHANGES_DEFAULT_LIMIT = 50;
export const MTALK_CONFIG_CHANGES_MAX_LIMIT = 200;
export const MtalkConfigChangesInput = Schema.Struct({
  limit: Schema.optionalKey(
    PositiveInt.check(Schema.isLessThanOrEqualTo(MTALK_CONFIG_CHANGES_MAX_LIMIT)),
  ),
});
export const MtalkConfigChangesResult = Schema.Struct({
  changes: Schema.Array(MtalkConfigChange),
  pending: Schema.Array(MtalkPendingChange),
});
export const MtalkDocsSearchInput = Schema.Struct({ query: Schema.optionalKey(Schema.String) });
export const MtalkDocsSearchResult = Schema.Struct({
  matches: Schema.Array(Schema.Struct({ path: Schema.String, text: Schema.String })),
});
export const MtalkAppProjectInfo = Schema.Struct({
  projectId: ProjectId,
  title: Schema.String,
  workspaceRoot: Schema.String,
});
export class MtalkConfigError extends Schema.TaggedError<MtalkConfigError>()("MtalkConfigError", {
  code: Schema.Literals(["forbidden", "secret", "invalid", "conflict", "unavailable", "storage"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
