import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import {
  AuthFilesystemReadScope,
  clientRpcRequiredScopes,
  WS_METHODS,
  VELO_CONFIG_CHANGES_DEFAULT_LIMIT,
  VELO_CONFIG_CHANGES_MAX_LIMIT,
  VeloConfigError,
  type VeloConfigScope,
  type VeloConfigUpdateInput,
  type VeloConfigUpdateResult,
  type VeloConfigChange,
  type VeloPendingChange,
  type VeloConfigDiff,
  type SecretRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import {
  LEGACY_APP_DB_FILENAME,
  normalizeLegacyServerSettingsPath,
} from "@t3tools/shared/legacyIdentity";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { rawServerSettingKeyToFleetEntryKey } from "@t3tools/shared/velo/fleetSettings";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as ServerConfig from "../../config.ts";
import * as FleetSettingsService from "../fleetSettings/FleetSettingsService.ts";
import { ConfigBackend, secretScopePath, type ExpectedEntrySnapshot } from "./ConfigBackend.ts";
import { AppJournal, type JournalSecretMeta } from "./AppJournal.ts";
import { appDocs } from "./docs.ts";
import { configSchemas } from "./workspace.ts";
import {
  at,
  atSegments,
  classify,
  collectSecretRefPaths,
  collectSecretRefs,
  containsStoredMarker,
  hasPath,
  parseSubpathSegments,
  redactPathValue,
  redactScopeRoot,
  replaceSegments,
  resolveSecretRefsInValue,
  secretRefSentinel,
  segments,
} from "./safety.ts";

export interface ConfigCaller {
  readonly actor: string;
  readonly canReadFiles?: boolean;
  readonly human?: boolean;
  readonly live?: boolean;
  readonly runtimeMode?: string;
  readonly interactionMode?: string;
  readonly linked?: boolean;
  readonly verifyAccess?: Effect.Effect<void, VeloConfigError>;
  readonly secretPaths?: ReadonlyArray<string>;
  readonly resolveSecretRefs?: (
    refs: ReadonlyArray<SecretRef>,
  ) => Effect.Effect<ReadonlyMap<SecretRef, string>, VeloConfigError>;
}
export function configSessionCaller(
  session: Pick<AuthenticatedSession, "sessionId" | "subject" | "scopes" | "isBot">,
) {
  const cli = session.subject === "cli" || session.isBot === true;
  // An agent can run the CLI. Only an interactive client with confirm access gets approval tokens.
  const human =
    !cli &&
    clientRpcRequiredScopes(WS_METHODS.veloConfigConfirm, undefined).every((scope) =>
      session.scopes.includes(scope),
    );
  return {
    actor: `${cli ? "cli" : "client"}:${session.sessionId}`,
    human,
    canReadFiles: session.scopes.includes(AuthFilesystemReadScope),
  } satisfies ConfigCaller;
}

export class VeloConfigService extends Context.Service<
  VeloConfigService,
  {
    readonly assertCanWrite: (caller: ConfigCaller) => Effect.Effect<void, VeloConfigError>;
    readonly read: (input: {
      readonly scope: VeloConfigScope;
      readonly path?: string;
    }) => Effect.Effect<{ scope: VeloConfigScope; value: unknown }, VeloConfigError>;
    readonly schema: (
      scope?: VeloConfigScope,
      path?: string,
    ) => Effect.Effect<{ schemas: Record<string, unknown> }, VeloConfigError>;
    readonly update: (
      input: VeloConfigUpdateInput,
      caller: ConfigCaller,
    ) => Effect.Effect<VeloConfigUpdateResult, VeloConfigError>;
    readonly confirm: (
      input: { readonly pendingId: string; readonly confirmationToken?: string },
      caller: ConfigCaller,
    ) => Effect.Effect<VeloConfigUpdateResult, VeloConfigError>;
    readonly validate: () => Effect.Effect<void, VeloConfigError>;
    readonly changes: (options?: {
      readonly includeTokens?: boolean;
      readonly limit?: number;
    }) => Effect.Effect<
      { changes: readonly VeloConfigChange[]; pending: readonly VeloPendingChange[] },
      VeloConfigError
    >;
    readonly revert: (
      changeId: string,
      caller: ConfigCaller,
    ) => Effect.Effect<VeloConfigUpdateResult, VeloConfigError>;
    readonly docsSearch: (
      query?: string,
    ) => Effect.Effect<{ matches: { path: string; text: string }[] }>;
  }
>()("t3/velo/app/VeloConfigService") {}

function access(caller: ConfigCaller) {
  if (caller.linked)
    throw new VeloConfigError({
      code: "forbidden",
      message: "Linked callers may read only. Open Your Velo App on the Mac you want to change.",
    });
  if (
    caller.runtimeMode === "approval-required" ||
    caller.interactionMode === "plan" ||
    (!caller.human && (!caller.live || caller.runtimeMode !== "full-access"))
  ) {
    throw new VeloConfigError({
      code: "forbidden",
      message:
        "Config writes require a live full-access thread outside plan mode or the owner CLI.",
    });
  }
}
const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = Object.entries(a),
    right = Object.entries(b);
  return (
    left.length === right.length &&
    left.every(
      ([key, value]) => Object.hasOwn(b, key) && same(value, (b as Record<string, unknown>)[key]),
    )
  );
};
const normalizeScopePath = (scope: VeloConfigScope, rawPath: string): string =>
  scope === "serverSettings" ? normalizeLegacyServerSettingsPath(rawPath) : rawPath;
const safeDiff = (diff: VeloConfigDiff): VeloConfigDiff => {
  const path = normalizeScopePath(diff.scope, diff.path);
  return {
    ...diff,
    path,
    before: redactPathValue(diff.before, path, diff.scope),
    after: redactPathValue(diff.after, path, diff.scope),
  };
};
const safeChange = (change: VeloConfigChange): VeloConfigChange => ({
  ...change,
  diff: safeDiff(change.diff),
});
const safePending = (pending: VeloPendingChange, includeToken = false): VeloPendingChange => {
  const { confirmationToken, ...rest } = pending;
  return {
    ...rest,
    ...(includeToken && confirmationToken !== undefined ? { confirmationToken } : {}),
    diff: safeDiff(pending.diff),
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
const isConfigError = Schema.is(VeloConfigError);
const storage = (cause: unknown) =>
  isConfigError(cause)
    ? cause
    : new VeloConfigError({
        code: "storage",
        message: "The config journal could not be saved. Check disk space and retry.",
        cause,
      });
const attempt = <A>(f: () => A) => Effect.try({ try: f, catch: storage });

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const backend = yield* ConfigBackend;
  const fleetSettingsOption = yield* Effect.serviceOption(
    FleetSettingsService.FleetSettingsService,
  );
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(config.stateDir, { recursive: true }).pipe(Effect.mapError(storage));
  const currentDbPath = path.join(config.stateDir, "velo-app.sqlite");
  const legacyDbPath = path.join(config.stateDir, LEGACY_APP_DB_FILENAME);
  const currentDbExists = yield* fs.exists(currentDbPath).pipe(Effect.mapError(storage));
  const legacyDbExists = currentDbExists
    ? false
    : yield* fs.exists(legacyDbPath).pipe(Effect.mapError(storage));
  const dbPath = legacyDbExists ? legacyDbPath : currentDbPath;
  const db = yield* Effect.acquireRelease(
    attempt(() => new AppJournal(dbPath)),
    (journal) => Effect.sync(() => journal.close()),
  );
  const random = yield* SecureRandom.SecureRandom;
  const mutex = yield* Semaphore.make(1);
  const clean = Effect.fn("VeloConfigService.clean")(function* () {
    const now = yield* Clock.currentTimeMillis;
    yield* attempt(() => db.prune(now));
  });
  const read = Effect.fn("VeloConfigService.read")(function* (input: {
    readonly scope: VeloConfigScope;
    readonly path?: string;
  }) {
    const configPath = normalizeScopePath(input.scope, input.path ?? "");
    yield* attempt(() => segments(configPath));
    const value = yield* backend.read(input.scope);
    // Redact the full document with scope context first so indexed leaf reads and MCP server names keep context.
    const redacted = redactScopeRoot(input.scope, value);
    return {
      scope: input.scope,
      value: configPath ? at(redacted, configPath) : redacted,
    };
  });
  const apply = Effect.fn("VeloConfigService.apply")(function* (
    diff: VeloConfigDiff,
    writeValue: unknown,
    tier: "tier1" | "tier2",
    actor: string,
    revertsChangeId?: string,
    writeOptions?: {
      readonly secretPaths?: ReadonlyArray<ReadonlyArray<string>>;
      readonly replaceMap?: boolean;
      readonly expectedEntry?: ExpectedEntrySnapshot;
      readonly verifyAccess?: Effect.Effect<void, VeloConfigError>;
    },
  ) {
    // Only redacted diffs and one-way HMAC fingerprints are persisted to the SQLite journal.
    const redactedDiff = safeDiff(diff);
    const intentBeforeSecret = yield* backend.secretState(diff.scope, diff.path);
    const change: VeloConfigChange = {
      changeId: yield* random.uuidV4(),
      diff: redactedDiff,
      tier,
      actor,
      appliedAt: DateTime.formatIso(yield* DateTime.now),
      revertedAt: null,
      ...(revertsChangeId === undefined ? {} : { revertsChangeId }),
    };
    const initialMeta: JournalSecretMeta = {
      beforeHash: intentBeforeSecret.hash,
      afterHash: "",
      hadSecretBefore: intentBeforeSecret.hasSecret,
      secretChanged: false,
    };
    // Refuse disk failures before touching config; retain the intent for recovery after a crash.
    yield* attempt(() => db.intent(change, initialMeta));
    // Capture exact before/after secret snapshots from the atomic settings write itself so concurrent rotations cannot poison the journal fingerprint.
    const { beforeSecret, afterSecret } = yield* backend
      .write(diff.scope, diff.path, writeValue, writeOptions)
      .pipe(Effect.tapError(() => attempt(() => db.discardIntent(change.changeId))));
    // Only block Undo when a previously stored secret slot was overwritten or removed (adding a new independent slot stays reversible).
    const secretLost = Array.from(beforeSecret.slots.entries()).some(
      ([slot, val]) => afterSecret.slots.get(slot) !== val,
    );
    const finalMeta: JournalSecretMeta = {
      beforeHash: beforeSecret.hash,
      afterHash: afterSecret.hash,
      hadSecretBefore: secretLost,
      secretChanged: beforeSecret.hash !== afterSecret.hash,
    };
    yield* attempt(() => db.finish(change, finalMeta));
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
  const update = Effect.fn("VeloConfigService.update")(
    function* (
      input: VeloConfigUpdateInput,
      caller: ConfigCaller,
    ): Effect.fn.Return<VeloConfigUpdateResult, VeloConfigError> {
      yield* attempt(() => access(caller));
      if (caller.verifyAccess !== undefined) yield* caller.verifyAccess;
      yield* clean();
      const configPath = normalizeScopePath(input.scope, input.path ?? "");
      yield* attempt(() => segments(configPath));
      const leafKey = configPath.split(".").at(-1) ?? "";
      if (!configPath && ["serverSettings", "fleetProfile"].includes(input.scope))
        return yield* new VeloConfigError({
          code: "invalid",
          message: "Choose one setting path so Undo changes only that setting.",
        });
      const secretRefs = yield* attempt(() => collectSecretRefs(input.value));
      const secretRefPaths =
        secretRefs.length > 0 ? yield* attempt(() => collectSecretRefPaths(input.value)) : [];
      if (secretRefs.length > 0 && caller.resolveSecretRefs === undefined) {
        return yield* new VeloConfigError({
          code: "invalid",
          message: "A secretRef can only be used from the thread that asked for it.",
        });
      }
      // Validate with unique sentinel placeholders first so validateOnly, schema errors, dropped fields, or non-secret targets never burn refs or leak CLI secrets.
      const sentinelMap = new Map<SecretRef, string>(
        secretRefs.map((ref, index) => [ref, secretRefSentinel(index)]),
      );
      const expectedSentinels = new Set(sentinelMap.values());
      let validationValue =
        secretRefs.length > 0
          ? yield* attempt(() => resolveSecretRefsInValue(input.value, sentinelMap, leafKey))
          : input.value;
      const secretPaths = caller.secretPaths;
      const cliSecretSegmentPaths: Array<ReadonlyArray<string>> = [];
      const blankSecretPaths: Array<readonly [ReadonlyArray<string>, string]> = [];
      if (secretPaths && secretPaths.length > 0) {
        let nextSentinelIndex = sentinelMap.size;
        const seenCliPaths = new Set<string>();
        for (const subpath of secretPaths) {
          const segs = yield* attempt(() => parseSubpathSegments(subpath, configPath, input.scope));
          const segKey = segs.join("\u0000");
          if (seenCliPaths.has(segKey)) {
            return yield* new VeloConfigError({
              code: "invalid",
              message: `Duplicate secret subpath "${subpath || "."}". Specify each secret field once.`,
            });
          }
          seenCliPaths.add(segKey);
          cliSecretSegmentPaths.push(segs);
          const actualVal = segs.length === 0 ? input.value : atSegments(input.value, segs);
          if (typeof actualVal === "string" && actualVal.trim() === "") {
            blankSecretPaths.push([segs, actualVal]);
          }
          const sentinel = secretRefSentinel(nextSentinelIndex++);
          expectedSentinels.add(sentinel);
          validationValue = yield* attempt(() =>
            segs.length === 0 ? sentinel : replaceSegments(validationValue, segs, sentinel),
          );
        }
      }
      // Preserve lossless segment paths (handling keys with dots like "github.com") for both CLI flags and secretRefs.
      const seenPathKeys = new Set<string>();
      const allSecretPaths: Array<ReadonlyArray<string>> = [];
      for (const segs of [...cliSecretSegmentPaths, ...secretRefPaths]) {
        const key = segs.join("\u0000");
        if (seenPathKeys.has(key)) continue;
        seenPathKeys.add(key);
        allSecretPaths.push(segs);
      }
      const current = yield* backend.read(input.scope);
      const redactedCurrent = redactScopeRoot(input.scope, current);
      const before = configPath ? at(redactedCurrent, configPath) : redactedCurrent;
      let normalized = yield* backend.validate(input.scope, configPath, validationValue, {
        canReadFiles: caller.canReadFiles !== false,
        ...(expectedSentinels.size > 0 ? { expectedSentinels } : {}),
        ...(allSecretPaths.length > 0 ? { secretPaths: allSecretPaths } : {}),
      });
      // When a CLI secret is empty or whitespace-only, re-compute the preview/journal diff using the destination schema's normalization.
      if (blankSecretPaths.length > 0) {
        let previewValue = validationValue;
        for (const [segs, rawBlank] of blankSecretPaths) {
          previewValue = yield* attempt(() =>
            segs.length === 0 ? rawBlank : replaceSegments(previewValue, segs, rawBlank),
          );
        }
        normalized = yield* backend.validate(
          input.scope,
          configPath,
          previewValue,
          allSecretPaths.length > 0 ? { secretPaths: allSecretPaths } : undefined,
        );
      }
      const diff = safeDiff({
        scope: input.scope,
        path: configPath,
        before,
        after: normalized ?? null,
        beforeExists: hasPath(current, configPath),
        afterExists: normalized !== undefined,
      });
      const tier = classify(input.scope, configPath, input.value);
      if (input.validateOnly)
        return {
          status: "valid",
          tier,
          diff,
        };
      if (caller.verifyAccess !== undefined) yield* caller.verifyAccess;
      const entryPath = secretScopePath(input.scope, configPath);
      const expectedEntry: ExpectedEntrySnapshot | undefined =
        input.scope === "serverSettings" || input.scope === "mcpServers"
          ? {
              path: entryPath,
              value: entryPath ? at(redactedCurrent, entryPath) : redactedCurrent,
              exists: hasPath(current, entryPath),
              conflictMessage:
                allSecretPaths.length > 0
                  ? "Target config changed while preparing credential write. Re-validate and retry."
                  : "Target config changed before write. Re-validate and retry.",
            }
          : undefined;
      let writeValue = input.value;
      if (secretRefs.length > 0) {
        const resolved = yield* caller.resolveSecretRefs!(secretRefs);
        // Re-check live caller permissions after awaiting secretRef resolution.
        if (caller.verifyAccess !== undefined) yield* caller.verifyAccess;
        writeValue = yield* attempt(() => resolveSecretRefsInValue(input.value, resolved, leafKey));
      }
      return yield* apply(
        diff,
        writeValue,
        tier === "tier2" ? "tier2" : "tier1",
        caller.actor,
        undefined,
        allSecretPaths.length > 0 ||
          expectedEntry !== undefined ||
          caller.verifyAccess !== undefined
          ? {
              ...(allSecretPaths.length > 0 ? { secretPaths: allSecretPaths } : {}),
              ...(expectedEntry !== undefined ? { expectedEntry } : {}),
              ...(caller.verifyAccess !== undefined ? { verifyAccess: caller.verifyAccess } : {}),
            }
          : undefined,
      );
    },
    (effect) => mutex.withPermits(1)(effect),
  );
  const confirm = Effect.fn("VeloConfigService.confirm")(
    function* (
      input: { readonly pendingId: string; readonly confirmationToken?: string },
      caller: ConfigCaller,
    ): Effect.fn.Return<VeloConfigUpdateResult, VeloConfigError> {
      yield* attempt(() => access(caller));
      if (caller.verifyAccess !== undefined) yield* caller.verifyAccess;
      yield* clean();
      const pending = (yield* attempt(() => db.pending())).find(
        (p) =>
          p.pendingId === input.pendingId &&
          (input.confirmationToken === undefined ||
            p.confirmationToken === input.confirmationToken),
      );
      if (!pending)
        return yield* new VeloConfigError({
          code: "conflict",
          message: "Confirmation expired or was consumed. Request a fresh diff.",
        });
      const confirmPath = normalizeScopePath(pending.diff.scope, pending.diff.path);
      const confirmDiff =
        confirmPath === pending.diff.path ? pending.diff : { ...pending.diff, path: confirmPath };
      const current = yield* backend.read(confirmDiff.scope);
      const redactedCurrent = redactScopeRoot(confirmDiff.scope, current);
      const currentValue = confirmPath ? at(redactedCurrent, confirmPath) : redactedCurrent;
      const currentSecret = yield* backend.secretState(confirmDiff.scope, confirmPath);
      if (
        currentSecret.hasSecret ||
        containsStoredMarker(confirmDiff.before) ||
        containsStoredMarker(confirmDiff.after)
      ) {
        return yield* new VeloConfigError({
          code: "conflict",
          message:
            "Cannot confirm a legacy pending change touching stored credentials. Request a fresh edit instead.",
        });
      }
      if (
        !same(currentValue, redactPathValue(confirmDiff.before, confirmPath, confirmDiff.scope)) ||
        hasPath(current, confirmPath) !== confirmDiff.beforeExists
      )
        return yield* new VeloConfigError({
          code: "conflict",
          message: "Config changed after the preview. Request a fresh diff.",
        });
      const writeValue = confirmDiff.afterExists ? confirmDiff.after : undefined;
      yield* backend.validate(confirmDiff.scope, confirmPath, writeValue, {
        canReadFiles: caller.canReadFiles !== false,
      });
      yield* attempt(() => db.consume(pending.pendingId));
      return yield* apply(confirmDiff, writeValue, "tier1", caller.actor, undefined, {
        expectedEntry: {
          path: confirmPath,
          value: redactPathValue(confirmDiff.before, confirmPath, confirmDiff.scope),
          exists: confirmDiff.beforeExists,
          rejectSecretPresent: true,
          conflictMessage: "Config changed after the preview. Request a fresh diff.",
        },
        ...(caller.verifyAccess !== undefined ? { verifyAccess: caller.verifyAccess } : {}),
      });
    },
    (effect) => mutex.withPermits(1)(effect),
  );
  const changes = Effect.fn("VeloConfigService.changes")(function* (options?: {
    readonly includeTokens?: boolean;
    readonly limit?: number;
  }) {
    yield* clean();
    const includeTokens = options?.includeTokens === true;
    const limit = Math.max(
      1,
      Math.min(options?.limit ?? VELO_CONFIG_CHANGES_DEFAULT_LIMIT, VELO_CONFIG_CHANGES_MAX_LIMIT),
    );
    return yield* attempt(() => ({
      changes: db.changes().slice(0, limit).map(safeChange),
      pending: db.pending().map((entry) => safePending(entry, includeTokens)),
    }));
  });
  const revert = Effect.fn("VeloConfigService.revert")(
    function* (
      id: string,
      caller: ConfigCaller,
    ): Effect.fn.Return<VeloConfigUpdateResult, VeloConfigError> {
      yield* attempt(() => access(caller));
      if (caller.verifyAccess !== undefined) yield* caller.verifyAccess;
      yield* clean();
      const change = (yield* attempt(() => db.changes())).find((entry) => entry.changeId === id);
      if (!change || change.revertedAt)
        return yield* new VeloConfigError({
          code: "conflict",
          message: "Change is missing, expired, or already reverted.",
        });
      const meta = yield* attempt(() => db.meta(change.changeId));
      if (meta !== undefined && meta.hadSecretBefore && meta.secretChanged) {
        return yield* new VeloConfigError({
          code: "conflict",
          message:
            "Cannot undo a change that overwrote or removed stored credentials because previous secret values are not saved in the undo journal. Set the credential again instead.",
        });
      }
      const revertPath = normalizeScopePath(change.diff.scope, change.diff.path);
      const current = yield* backend.read(change.diff.scope);
      const redactedCurrent = redactScopeRoot(change.diff.scope, current);
      const currentValue = revertPath ? at(redactedCurrent, revertPath) : redactedCurrent;
      const expectedAfterValue = redactPathValue(change.diff.after, revertPath, change.diff.scope);
      if (
        !same(currentValue, expectedAfterValue) ||
        hasPath(current, revertPath) !== change.diff.afterExists
      )
        return yield* new VeloConfigError({
          code: "conflict",
          message:
            "Config changed since this change. Undo would overwrite it; request a fresh edit.",
        });
      const currentSecret = yield* backend.secretState(change.diff.scope, revertPath);
      if (
        meta === undefined &&
        (currentSecret.hasSecret ||
          containsStoredMarker(change.diff.before) ||
          containsStoredMarker(change.diff.after))
      ) {
        return yield* new VeloConfigError({
          code: "conflict",
          message:
            "Cannot safely undo a legacy change touching stored credentials because no secret fingerprint was recorded. Request a fresh edit instead.",
        });
      }
      if (meta !== undefined && currentSecret.hash !== meta.afterHash) {
        return yield* new VeloConfigError({
          code: "conflict",
          message:
            "Config changed since this change. Undo would overwrite it; request a fresh edit.",
        });
      }
      const writeValue = change.diff.beforeExists ? change.diff.before : undefined;
      yield* backend.validate(change.diff.scope, revertPath, writeValue, {
        canReadFiles: caller.canReadFiles !== false,
        replaceMap: true,
      });
      // Re-verify expected value and secret fingerprint atomically inside ServerSettingsService's write lock.
      const expectedUndoEntry: ExpectedEntrySnapshot = {
        path: revertPath,
        value: expectedAfterValue,
        exists: change.diff.afterExists,
        ...(meta !== undefined
          ? { expectedSecretHash: meta.afterHash }
          : { rejectSecretPresent: true }),
        conflictMessage:
          "Config changed since this change. Undo would overwrite it; request a fresh edit.",
      };
      const result = yield* apply(
        {
          ...change.diff,
          path: revertPath,
          before: change.diff.after,
          after: change.diff.before,
          beforeExists: change.diff.afterExists,
          afterExists: change.diff.beforeExists,
        },
        writeValue,
        "tier1",
        caller.actor,
        change.changeId,
        {
          replaceMap: true,
          expectedEntry: expectedUndoEntry,
          ...(caller.verifyAccess !== undefined ? { verifyAccess: caller.verifyAccess } : {}),
        },
      );
      return result;
    },
    (effect) => mutex.withPermits(1)(effect),
  );
  // A crash between the config write and journal completion is resolved against the actual config.
  const pendingIntents = yield* attempt(() => db.intents()).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Failed to read pending Velo config journal intents on startup", error),
    ),
    Effect.orElseSucceed(() => [] as readonly VeloConfigChange[]),
  );
  for (const intent of pendingIntents) {
    yield* Effect.gen(function* () {
      const intentPath = normalizeScopePath(intent.diff.scope, intent.diff.path);
      const normalizedIntent =
        intentPath === intent.diff.path
          ? intent
          : { ...intent, diff: { ...intent.diff, path: intentPath } };
      const current = yield* backend.read(normalizedIntent.diff.scope);
      const redactedCurrent = redactScopeRoot(normalizedIntent.diff.scope, current);
      const currentValue = intentPath ? at(redactedCurrent, intentPath) : redactedCurrent;
      const meta = yield* attempt(() => db.meta(normalizedIntent.changeId));
      const currentSecret = yield* backend.secretState(normalizedIntent.diff.scope, intentPath);
      const nonSecretMatches =
        same(
          currentValue,
          redactPathValue(normalizedIntent.diff.after, intentPath, normalizedIntent.diff.scope),
        ) && hasPath(current, intentPath) === normalizedIntent.diff.afterExists;
      // When before/after redacted shapes are identical (e.g. secret rotation), confirm the secret hash actually moved.
      const redactedUnchanged =
        same(
          redactPathValue(normalizedIntent.diff.before, intentPath, normalizedIntent.diff.scope),
          redactPathValue(normalizedIntent.diff.after, intentPath, normalizedIntent.diff.scope),
        ) && normalizedIntent.diff.beforeExists === normalizedIntent.diff.afterExists;
      const appliedMatch =
        nonSecretMatches &&
        (!redactedUnchanged || (meta !== undefined && currentSecret.hash !== meta.beforeHash));
      if (appliedMatch) {
        // Crash recovery cannot prove whether currentSecret came from this intent or a later rotation,
        // so refuse credential Undo on recovered secret-bearing intents rather than erasing a newer key.
        const involvesSecret =
          currentSecret.hasSecret ||
          containsStoredMarker(normalizedIntent.diff.before) ||
          containsStoredMarker(normalizedIntent.diff.after) ||
          (meta !== undefined && (meta.hadSecretBefore || meta.beforeHash !== currentSecret.hash));
        const recoveredMeta: JournalSecretMeta | undefined =
          meta === undefined
            ? undefined
            : involvesSecret
              ? {
                  ...meta,
                  afterHash: "recovered-unverified",
                  hadSecretBefore: true,
                  secretChanged: true,
                }
              : {
                  ...meta,
                  afterHash: currentSecret.hash,
                  secretChanged: false,
                };
        yield* attempt(() => db.finish(normalizedIntent, recoveredMeta));
      } else {
        yield* attempt(() => db.discardIntent(normalizedIntent.changeId));
      }
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Failed to recover Velo config intent ${intent.changeId} on startup`,
          error,
        ),
      ),
    );
  }
  return VeloConfigService.of({
    assertCanWrite: Effect.fn("VeloConfigService.assertCanWrite")((caller: ConfigCaller) =>
      attempt(() => access(caller)),
    ),
    read,
    update,
    confirm,
    changes,
    revert,
    validate: Effect.fn("VeloConfigService.validate")(function* () {
      for (const scope of ["serverSettings", "keybindings", "mcpServers", "fleetProfile"] as const)
        yield* backend.validate(scope, "", yield* backend.read(scope));
    }),
    schema: Effect.fn("VeloConfigService.schema")(function* (
      scope?: VeloConfigScope,
      configPath?: string,
    ) {
      const schemas = yield* attempt(configSchemas);
      if (!scope) return { schemas };
      if (!configPath) return { schemas: { [scope]: schemas[scope] } };
      const normalizedPath = normalizeScopePath(scope, configPath);
      const narrowed = yield* attempt(() => narrowSchema(schemas[scope], normalizedPath));
      if (narrowed === undefined)
        return yield* new VeloConfigError({
          code: "invalid",
          message: `Unknown schema path "${configPath}" in ${scope}.`,
        });
      return { schemas: { [`${scope}.${normalizedPath}`]: narrowed } };
    }),
    docsSearch: Effect.fn("VeloConfigService.docsSearch")((query = "") =>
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
export const layer = Layer.effect(VeloConfigService, make);
