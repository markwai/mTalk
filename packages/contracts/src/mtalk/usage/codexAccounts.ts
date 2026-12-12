import * as Schema from "effect/Schema";
import { EnvironmentId, IsoDateTime, TrimmedNonEmptyString } from "../../baseSchemas.ts";
import { UsageLimitSourceId } from "../../usageLimitSourceId.ts";

const id = Schema.isPattern(/^[a-zA-Z0-9_.-]{1,255}$/);
export const CodexFleetTarget = Schema.Struct({
  environmentId: EnvironmentId.check(id),
  sourceId: Schema.optionalKey(UsageLimitSourceId.check(id)),
});
export type CodexFleetTarget = typeof CodexFleetTarget.Type;

const targets = Schema.Array(CodexFleetTarget).check(
  Schema.isMinLength(1),
  Schema.makeFilter(
    (items) => new Set(items.map((item) => item.environmentId)).size === items.length,
  ),
);
export const CodexFleetIdentity = Schema.Struct({
  email: TrimmedNonEmptyString.check(
    Schema.isMaxLength(320),
    Schema.isPattern(/^[^\s@:/?#\\]+@[^\s@:/?#\\]+$/),
  ),
  workspaceId: Schema.optionalKey(TrimmedNonEmptyString.check(id)),
});
export type CodexFleetIdentity = typeof CodexFleetIdentity.Type;

export const isCodexFleetIdentity = Schema.is(CodexFleetIdentity);

export function codexIdentity(account: {
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
}) {
  const workspaceId = account.workspaceId?.trim();
  return {
    email: account.email?.trim().toLowerCase() ?? "",
    ...(workspaceId ? { workspaceId } : {}),
  };
}

export function codexAccountKey(account: Parameters<typeof codexIdentity>[0]) {
  const { email, workspaceId } = codexIdentity(account);
  return JSON.stringify([email, workspaceId]);
}

// Only two known, different workspaces can establish separate accounts for one email.
export function codexIdentitiesOverlap(
  left: Parameters<typeof codexIdentity>[0],
  right: Parameters<typeof codexIdentity>[0],
) {
  const a = codexIdentity(left);
  const b = codexIdentity(right);
  return (
    a.email === b.email && (!a.workspaceId || !b.workspaceId || a.workspaceId === b.workspaceId)
  );
}

export const CodexFleetAccount = Schema.Struct({ ...CodexFleetIdentity.fields, targets });
export type CodexFleetAccount = typeof CodexFleetAccount.Type;

export const CodexFleetAccountsFile = Schema.Struct({
  version: Schema.Literal(1),
  savedAt: IsoDateTime.check(Schema.makeFilter((value) => Number.isFinite(Date.parse(value)))),
  accounts: Schema.Array(CodexFleetAccount).check(
    Schema.makeFilter((rows) => new Set(rows.map(codexAccountKey)).size === rows.length),
  ),
});
export type CodexFleetAccountsFile = typeof CodexFleetAccountsFile.Type;

export const CodexFleetAccountsSnapshot = Schema.Struct({
  accounts: Schema.Array(CodexFleetAccount),
  destination: Schema.NullOr(TrimmedNonEmptyString),
  machines: Schema.Array(Schema.Struct({ environmentId: EnvironmentId, label: Schema.String })),
});
export type CodexFleetAccountsSnapshot = typeof CodexFleetAccountsSnapshot.Type;

export const CodexFleetAccountsSaveInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("enroll"),
    destination: TrimmedNonEmptyString,
    sourceId: UsageLimitSourceId,
    hubRevision: TrimmedNonEmptyString,
    accountId: TrimmedNonEmptyString,
    revision: TrimmedNonEmptyString,
    targets,
  }),
  Schema.Struct({
    action: Schema.Literal("update"),
    destination: TrimmedNonEmptyString,
    previous: CodexFleetAccount,
    targets: Schema.Array(CodexFleetTarget),
  }),
]);
export type CodexFleetAccountsSaveInput = typeof CodexFleetAccountsSaveInput.Type;
