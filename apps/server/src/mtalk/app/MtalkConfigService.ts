import {
  AuthFilesystemReadScope,
  clientRpcRequiredScopes,
  WS_METHODS,
  MTALK_CONFIG_CHANGES_DEFAULT_LIMIT,
  MTALK_CONFIG_CHANGES_MAX_LIMIT,
  MtalkConfigError,
  type ProjectId,
  type MtalkConfigScope,
  type MtalkConfigUpdateInput,
  type MtalkConfigUpdateResult,
  type MtalkConfigChange,
  type MtalkPendingChange,
  type MtalkConfigDiff,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { rawServerSettingKeyToFleetEntryKey } from "@t3tools/shared/mtalk/fleetSettings";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import * as FleetSettingsService from "../fleetSettings/FleetSettingsService.ts";
import type { SecretRequests } from "../../secrets/SecretRequests.ts";
import { isUsageChange, makeUsageConfig } from "./usageConfig.ts";
import { ConfigBackend } from "./ConfigBackend.ts";
import { AppJournal } from "./AppJournal.ts";
import { appDocs } from "./docs.ts";
import { configSchemas } from "./workspace.ts";
import { at, classify, hasPath, record, redact, rejectPlainSecrets, segments } from "./safety.ts";

export interface ConfigCaller {
  readonly actor: string;
  readonly canReadFiles?: boolean;
  readonly projectId?: ProjectId;
  readonly requests?: Pick<SecretRequests["Service"], "consume" | "check">;
  readonly human?: boolean;
  readonly live?: boolean;
  readonly runtimeMode?: string;
  readonly interactionMode?: string;
  readonly linked?: boolean;
}

export function configSessionCaller(
  session: Pick<AuthenticatedSession, "sessionId" | "subject" | "scopes" | "isBot">,
) {
  const cli = session.subject === "cli" || session.isBot === true;
  // An agent can run the CLI. Only an interactive client with confirm access gets approval tokens.
  const human =
    !cli &&
    clientRpcRequiredScopes(WS_METHODS.mtalkConfigConfirm, undefined).every((scope) =>
      session.scopes.includes(scope),
    );
  return {
    actor: `${cli ? "cli" : "client"}:${session.sessionId}`,
    human,
    canReadFiles: session.scopes.includes(AuthFilesystemReadScope),
    ...(cli ? { live: true, runtimeMode: "auto" } : {}),
  } satisfies ConfigCaller;
}

export class MtalkConfigService extends Context.Service<
  MtalkConfigService,
  {
    readonly assertCanWrite: (caller: ConfigCaller) => Effect.Effect<void, MtalkConfigError>;
    readonly read: (input: {
      readonly scope: MtalkConfigScope;
      readonly path?: string;
    }) => Effect.Effect<{ scope: MtalkConfigScope; value: unknown }, MtalkConfigError>;
    readonly schema: (
      scope?: MtalkConfigScope,
      path?: string,
    ) => Effect.Effect<{ schemas: Record<string, unknown> }, MtalkConfigError>;
    readonly update: (
      input: MtalkConfigUpdateInput,
      caller: ConfigCaller,
    ) => Effect.Effect<MtalkConfigUpdateResult, MtalkConfigError>;
    readonly confirm: (
      input: { readonly pendingId: string; readonly confirmationToken?: string },
      caller: ConfigCaller,
    ) => Effect.Effect<MtalkConfigUpdateResult, MtalkConfigError>;
    readonly validate: () => Effect.Effect<void, MtalkConfigError>;
    readonly changes: (options?: {
      readonly includeTokens?: boolean;
      readonly limit?: number;
    }) => Effect.Effect<
      { changes: readonly MtalkConfigChange[]; pending: readonly MtalkPendingChange[] },
      MtalkConfigError
    >;
    readonly revert: (
      changeId: string,
      caller: ConfigCaller,
    ) => Effect.Effect<MtalkConfigUpdateResult, MtalkConfigError>;
    readonly docsSearch: (
      query?: string,
    ) => Effect.Effect<{ matches: { path: string; text: string }[] }>;
  }
>()("t3/mtalk/app/MtalkConfigService") {}

function access(caller: ConfigCaller) {
  if (caller.linked)
    throw new MtalkConfigError({
      code: "forbidden",
      message: "Linked callers may read only. Open Your mTalk App on the Mac you want to change.",
    });
  if (
    caller.runtimeMode === "approval-required" ||
    caller.interactionMode === "plan" ||
    (!caller.human && (!caller.live || !caller.runtimeMode))
  ) {
    throw new MtalkConfigError({
      code: "forbidden",
      message: "Config writes require a live thread above Supervised and outside plan mode.",
    });
  }
}
const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  const left = Object.entries(a),
    right = Object.entries(b);
  return (
    left.length === right.length &&
    left.every(
      ([key, value]) => Object.hasOwn(b, key) && same(value, (b as Record<string, unknown>)[key]),
    )
  );
};
const safeChange = (change: MtalkConfigChange): MtalkConfigChange => ({
  ...change,
  diff: { ...change.diff, before: redact(change.diff.before), after: redact(change.diff.after) },
});
const safePending = (pending: MtalkPendingChange, includeToken = false): MtalkPendingChange => {
  const { confirmationToken, ...rest } = pending;
  return {
    ...rest,
    ...(includeToken && confirmationToken !== undefined ? { confirmationToken } : {}),
    diff: {
      ...pending.diff,
      before: redact(pending.diff.before),
      after: redact(pending.diff.after),
    },
  };
};
function narrowSchema(root: unknown, configPath: string): unknown {
  let cursor = root;
  for (const seg of segments(configPath)) {
    if (cursor === null || typeof cursor !== "object") return undefined;
    const obj = cursor as Record<string, unknown>;
    const props = obj.properties;
    if (props !== null && typeof props === "object" && Object.hasOwn(props, seg)) {
      cursor = (props as Record<string, unknown>)[seg];
      continue;
    }
    if (
      obj.additionalProperties !== null &&
      typeof obj.additionalProperties === "object" &&
      !Array.isArray(obj.additionalProperties)
    ) {
      cursor = obj.additionalProperties;
      continue;
    }
    return undefined;
  }
  return cursor;
}
const isConfigError = Schema.is(MtalkConfigError);
const storage = (cause: unknown) =>
  isConfigError(cause)
    ? cause
    : new MtalkConfigError({
        code: "storage",
        message: "The config journal could not be saved. Check disk space and retry.",
        cause,
      });
const attempt = <A>(f: () => A) => Effect.try({ try: f, catch: storage });

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const backend = yield* ConfigBackend;
  const usage = yield* makeUsageConfig;
  const fleetSettingsOption = yield* Effect.serviceOption(
    FleetSettingsService.FleetSettingsService,
  );
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(config.stateDir, { recursive: true }).pipe(Effect.mapError(storage));
  const db = yield* Effect.acquireRelease(
    attempt(() => new AppJournal(path.join(config.stateDir, "mtalk-app.sqlite"))),
    (journal) => Effect.sync(() => journal.close()),
  );
  const random = yield* SecureRandom.SecureRandom;
  const mutex = yield* Semaphore.make(1);
  const clean = Effect.fn("MtalkConfigService.clean")(function* () {
    const now = yield* Clock.currentTimeMillis;
    yield* attempt(() => db.prune(now));
  });
  const read = Effect.fn("MtalkConfigService.read")(function* (input: {
    readonly scope: MtalkConfigScope;
    readonly path?: string;
  }) {
    yield* attempt(() => segments(input.path ?? ""));
    const value = yield* backend.read(input.scope);
    // Generated ids include dotted IP addresses. Prefer the complete id over path traversal.
    if (input.path?.startsWith("usageLimitSources.") && isUsageChange(input)) {
      const sources = record(record(value).usageLimitSources);
      const id = input.path.slice("usageLimitSources.".length);
      if (Object.hasOwn(sources, id)) return { scope: input.scope, value: redact(sources[id]) };
      const dot = id.lastIndexOf(".");
      if (dot > 0 && Object.hasOwn(sources, id.slice(0, dot))) {
        const field = id.slice(dot + 1);
        const source = record(sources[id.slice(0, dot)]);
        return {
          scope: input.scope,
          value: Object.hasOwn(source, field) ? redact(source[field], field) : null,
        };
      }
    }
    return {
      scope: input.scope,
      value: redact(input.path ? at(value, input.path) : value, input.path?.split(".").at(-1)),
    };
  });
  const apply = Effect.fn("MtalkConfigService.apply")(function* (
    proposed: MtalkConfigDiff,
    tier: "tier1" | "tier2",
    caller: ConfigCaller,
    { pendingId, revertsChangeId }: { pendingId?: string; revertsChangeId?: string } = {},
  ) {
    const actor = caller.actor;
    const prepared = isUsageChange(proposed) ? yield* usage.prepare(proposed, caller) : null;
    if (pendingId !== undefined) yield* attempt(() => db.consume(pendingId));
    const diff = prepared?.diff ?? proposed;
    const change: MtalkConfigChange = {
      changeId: yield* random.uuidV4(),
      diff,
      tier,
      actor,
      appliedAt: DateTime.formatIso(yield* DateTime.now),
      revertedAt: null,
      ...(revertsChangeId === undefined ? {} : { revertsChangeId }),
    };
    // Refuse disk failures before touching config; retain the intent for recovery after a crash.
    yield* attempt(() => db.intent(change));
    yield* (
      prepared?.write ??
      backend.write(diff.scope, diff.path, diff.afterExists ? diff.after : undefined)
    ).pipe(Effect.tapError(() => attempt(() => db.discardIntent(change.changeId))));
    yield* attempt(() => db.finish(change));
    let fleetNote:
      | { readonly fleetScope: "fleet" | "local-override" | "local"; readonly note: string }
      | undefined;
    if (diff.scope === "serverSettings" && Option.isSome(fleetSettingsOption)) {
      const topKey = diff.path.split(".")[0] ?? "";
      const entryKey = rawServerSettingKeyToFleetEntryKey(topKey);
      if (entryKey !== null) {
        const snapshot = yield* fleetSettingsOption.value
          .getSnapshot()
          .pipe(Effect.orElseSucceed(() => null));
        if (snapshot?.fleetConnected && !snapshot.devServerBlocked && !snapshot.pausedReason) {
          const overridden = snapshot.overrideKeys.includes(entryKey);
          fleetNote = overridden
            ? {
                fleetScope: "local-override",
                note: "Applied on this Mac only (local override is active).",
              }
            : {
                fleetScope: "fleet",
                note: revertsChangeId
                  ? "Reverted on this Mac. Fleet sync pending."
                  : "Saved on this Mac. Fleet sync pending.",
              };
        }
      }
    }
    return {
      status: "applied" as const,
      change: safeChange(change),
      ...fleetNote,
    };
  }, Effect.uninterruptible);
  const update = Effect.fn("MtalkConfigService.update")(
    function* (
      input: MtalkConfigUpdateInput,
      caller: ConfigCaller,
    ): Effect.fn.Return<MtalkConfigUpdateResult, MtalkConfigError> {
      yield* attempt(() => access(caller));
      yield* clean();
      const configPath = input.path ?? "";
      yield* attempt(() => segments(configPath));
      const tier = classify(input.scope, configPath, input.value);
      if (tier === "tier3")
        return yield* new MtalkConfigError({
          code: "forbidden",
          message:
            "This can lock you out or destroy data. Use the manual control in Settings → Sharing & access / Fleet, managed policy, or the project menu.",
        });
      if (!configPath && ["serverSettings", "fleetProfile"].includes(input.scope))
        return yield* new MtalkConfigError({
          code: "invalid",
          message: "Choose one setting path so Undo changes only that setting.",
        });
      const diff: MtalkConfigDiff = isUsageChange(input)
        ? yield* usage.preview(input, caller)
        : yield* Effect.gen(function* () {
            yield* attempt(() => rejectPlainSecrets(input.value, configPath.split(".").at(-1)));
            const current = yield* backend.read(input.scope);
            const before = configPath ? at(current, configPath) : current;
            yield* attempt(() => rejectPlainSecrets(before, configPath.split(".").at(-1)));
            // Legacy literals have already been redacted by the adapter and cannot safely be journaled or restored.
            if ((yield* attempt(() => JSON.stringify(before)))?.includes("••••••"))
              return yield* new MtalkConfigError({
                code: "secret",
                message:
                  "This object contains stored credentials. Edit a narrower preference path or use Settings and request_secret.",
              });
            const normalized = yield* backend.validate(input.scope, configPath, input.value);
            return {
              scope: input.scope,
              path: configPath,
              before,
              after: normalized ?? null,
              beforeExists: hasPath(current, configPath),
              afterExists: normalized !== undefined,
            };
          });
      if (input.validateOnly)
        return {
          status: "valid",
          tier,
          diff: { ...diff, before: redact(diff.before), after: redact(diff.after) },
        };
      if (tier === "tier1") return yield* apply(diff, tier, caller);
      const pending: MtalkPendingChange = {
        pendingId: yield* random.uuidV4(),
        confirmationToken: yield* random.uuidV4(),
        actor: caller.actor,
        diff,
        expiresAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 15 })),
      };
      yield* attempt(() => db.stage(pending));
      return { status: "pending", pending: safePending(pending, caller.human === true) };
    },
    (effect) => mutex.withPermits(1)(effect),
  );
  const confirm = Effect.fn("MtalkConfigService.confirm")(
    function* (
      input: { readonly pendingId: string; readonly confirmationToken?: string },
      caller: ConfigCaller,
    ): Effect.fn.Return<MtalkConfigUpdateResult, MtalkConfigError> {
      yield* attempt(() => access(caller));
      if (!caller.human)
        return yield* new MtalkConfigError({
          code: "forbidden",
          message: "The owner must explicitly approve the exact diff before confirming.",
        });
      yield* clean();
      const pending = (yield* attempt(() => db.pending())).find(
        (p) =>
          p.pendingId === input.pendingId &&
          (input.confirmationToken === undefined ||
            p.confirmationToken === input.confirmationToken),
      );
      if (!pending)
        return yield* new MtalkConfigError({
          code: "conflict",
          message: "Confirmation expired or was consumed. Request a fresh diff.",
        });
      if (isUsageChange(pending.diff)) {
        if (
          caller.live &&
          (!caller.projectId ||
            caller.actor !== pending.actor ||
            caller.runtimeMode !== "full-access" ||
            caller.interactionMode !== "default")
        )
          return yield* new MtalkConfigError({
            code: "forbidden",
            message: "Approve this source in Settings or from its original full-access thread.",
          });
      } else {
        const current = yield* backend.read(pending.diff.scope);
        if (
          !same(
            pending.diff.path ? at(current, pending.diff.path) : current,
            pending.diff.before,
          ) ||
          hasPath(current, pending.diff.path) !== pending.diff.beforeExists
        )
          return yield* new MtalkConfigError({
            code: "conflict",
            message: "Config changed after the preview. Request a fresh diff.",
          });
        yield* backend.validate(pending.diff.scope, pending.diff.path, pending.diff.after);
      }
      return yield* apply(pending.diff, "tier2", caller, { pendingId: pending.pendingId });
    },
    (effect) => mutex.withPermits(1)(effect),
  );
  const changes = Effect.fn("MtalkConfigService.changes")(function* (options?: {
    readonly includeTokens?: boolean;
    readonly limit?: number;
  }) {
    yield* clean();
    const includeTokens = options?.includeTokens === true;
    const limit = Math.max(
      1,
      Math.min(
        options?.limit ?? MTALK_CONFIG_CHANGES_DEFAULT_LIMIT,
        MTALK_CONFIG_CHANGES_MAX_LIMIT,
      ),
    );
    return yield* attempt(() => ({
      changes: db.changes().slice(0, limit).map(safeChange),
      pending: db.pending().map((entry) => safePending(entry, includeTokens)),
    }));
  });
  const revert = Effect.fn("MtalkConfigService.revert")(
    function* (
      id: string,
      caller: ConfigCaller,
    ): Effect.fn.Return<MtalkConfigUpdateResult, MtalkConfigError> {
      yield* attempt(() => access(caller));
      yield* clean();
      const change = (yield* attempt(() => db.changes())).find((entry) => entry.changeId === id);
      if (!change || change.revertedAt)
        return yield* new MtalkConfigError({
          code: "conflict",
          message: "Change is missing, expired, or already reverted.",
        });
      if (!isUsageChange(change.diff)) {
        const current = yield* backend.read(change.diff.scope);
        if (
          !same(change.diff.path ? at(current, change.diff.path) : current, change.diff.after) ||
          hasPath(current, change.diff.path) !== change.diff.afterExists
        )
          return yield* new MtalkConfigError({
            code: "conflict",
            message:
              "Config changed since this change. Undo would overwrite it; request a fresh edit.",
          });
      }
      if (
        change.tier === "tier2" &&
        (!caller.human ||
          (isUsageChange(change.diff) &&
            caller.live &&
            (!caller.projectId ||
              caller.runtimeMode !== "full-access" ||
              caller.interactionMode !== "default")))
      )
        return yield* new MtalkConfigError({
          code: "forbidden",
          message: "Undo of a code-running change needs the owner's approval.",
        });
      if (!isUsageChange(change.diff))
        yield* backend.validate(
          change.diff.scope,
          change.diff.path,
          change.diff.beforeExists ? change.diff.before : undefined,
        );
      const result = yield* apply(
        {
          ...change.diff,
          before: change.diff.after,
          after: change.diff.before,
          beforeExists: change.diff.afterExists,
          afterExists: change.diff.beforeExists,
        },
        change.tier === "tier2" ? "tier2" : "tier1",
        caller,
        { revertsChangeId: change.changeId },
      );
      return result;
    },
    (effect) => mutex.withPermits(1)(effect),
  );
  // A crash between the config write and journal completion is resolved against the actual config.
  const pendingIntents = yield* attempt(() => db.intents()).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Failed to read pending mTalk config journal intents on startup", error),
    ),
    Effect.orElseSucceed(() => [] as readonly MtalkConfigChange[]),
  );
  for (const intent of pendingIntents) {
    yield* Effect.gen(function* () {
      const current = yield* backend.read(intent.diff.scope);
      if (
        isUsageChange(intent.diff)
          ? yield* usage.matches(intent.diff.path, intent.diff.after)
          : same(intent.diff.path ? at(current, intent.diff.path) : current, intent.diff.after)
      )
        yield* attempt(() => db.finish(intent));
      else yield* attempt(() => db.discardIntent(intent.changeId));
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Failed to recover mTalk config intent ${intent.changeId} on startup`,
          error,
        ),
      ),
    );
  }
  return MtalkConfigService.of({
    assertCanWrite: Effect.fn("MtalkConfigService.assertCanWrite")((caller: ConfigCaller) =>
      attempt(() => access(caller)),
    ),
    read,
    update,
    confirm,
    changes,
    revert,
    validate: Effect.fn("MtalkConfigService.validate")(function* () {
      for (const scope of ["serverSettings", "keybindings", "mcpServers", "fleetProfile"] as const)
        yield* backend.validate(scope, "", yield* backend.read(scope));
    }),
    schema: Effect.fn("MtalkConfigService.schema")(function* (
      scope?: MtalkConfigScope,
      configPath?: string,
    ) {
      const schemas = yield* attempt(configSchemas);
      if (!scope) return { schemas };
      if (!configPath) return { schemas: { [scope]: schemas[scope] } };
      const narrowed = yield* attempt(() => narrowSchema(schemas[scope], configPath));
      if (narrowed === undefined)
        return yield* new MtalkConfigError({
          code: "invalid",
          message: `Unknown schema path "${configPath}" in ${scope}.`,
        });
      return { schemas: { [`${scope}.${configPath}`]: narrowed } };
    }),
    docsSearch: Effect.fn("MtalkConfigService.docsSearch")((query = "") =>
      Effect.sync(() => {
        const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
        const maxChars = terms.length === 0 ? 240 : 5000;
        return {
          matches: Object.entries(appDocs)
            .filter(([name, text]) =>
              terms.every((term) => `${name} ${text}`.toLowerCase().includes(term)),
            )
            .slice(0, 10)
            .map(([name, text]) => ({ path: `docs/${name}`, text: text.slice(0, maxChars) })),
        };
      }),
    ),
  });
});
export const layer = Layer.effect(MtalkConfigService, make);
