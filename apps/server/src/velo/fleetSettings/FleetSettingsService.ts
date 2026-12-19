import { configuredProductHome, defaultProductHome } from "@t3tools/shared/productHome";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Local state dir resolution and atomic JSON persistence in ~/.velo/userdata/.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Path helpers for local state dir and state file.
import * as NodePath from "node:path";

import {
  DEFAULT_SERVER_SETTINGS,
  FLEET_SERVER_SETTING_ENTRY_KEYS,
  FleetSettingsError,
  type FleetServerSettingEntryKey,
  type FleetSettingEntry,
  type FleetSettingKeyState,
  type FleetSettingsJoinConflict,
  type FleetSettingsResetInput,
  type FleetSettingsResolveJoinInput,
  type FleetSettingsSetOverrideInput,
  type FleetSettingsSnapshot,
  type VeloPublishedEnvironment,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import {
  buildPatchForFleetEntry,
  compareFleetEntries,
  computeFirstJoinPlan,
  decodeFleetEntryValue,
  defaultFleetEntryValue,
  detectChangedFleetEntries,
  extractFleetEntryValue,
  FLEET_DESTRUCTIVE_ENTRY_KEYS,
  FLEET_PROVIDER_SCOPED_ENTRY_KEYS,
  isCleanupEntryDestructive,
  isFleetEntryManagedLocked,
  isFleetServerSettingEntryKey,
  isProviderScopedEntryCompatible,
  mintFleetRevisionTimestamp,
  rawServerSettingKeyToFleetEntryKey,
  resolveSelectionDriver,
  sameFleetJsonValue,
} from "@t3tools/shared/velo/fleetSettings";
import * as FleetDiagnostics from "../FleetDiagnostics.ts";
import * as FleetService from "../fleet/FleetService.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import { LEGACY_FLEET_SETTINGS_FILENAME } from "@t3tools/shared/legacyIdentity";
import { pickStateFilename } from "@t3tools/shared/productIdentity";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettingsModule from "../../serverSettings.ts";
import * as FleetProfileService from "../remote/FleetProfileService.ts";
import {
  readFleetSettingsFile,
  saveFleetSettingsFile,
  type FleetSettingsFileRead,
  type FleetSettingsRepo,
} from "./fleetSettingsFile.ts";

const LOCAL_STATE_FILENAME = "velo-fleet-settings.json";
const DEFAULT_FLUSH_DEBOUNCE_MS = 2_500;

interface PersistedFleetSettingsState {
  readonly version: 1;
  readonly repoFullName: string | null;
  readonly repositoryId: number | null;
  readonly joinedRepoFullName: string | null;
  readonly remoteSha: string | null;
  readonly lastSyncedAt: string | null;
  readonly remoteServerEntries: Record<string, FleetSettingEntry>;
  /** Values last applied from a fleet, preserved across repo switch so old fleet values never re-seed. */
  readonly appliedFromFleetValues: Record<string, unknown>;
  readonly acceptedDestructiveCleanup: boolean;
  readonly localOverrides: FleetServerSettingEntryKey[];
  readonly pendingWrites: Record<string, FleetSettingEntry>;
  readonly joinConflicts: FleetSettingsJoinConflict[];
}

function defaultStateDir(): string {
  return NodePath.resolve(configuredProductHome(process.env) ?? defaultProductHome(), "userdata");
}

export function isFleetSettingsDevIsolatedServer(
  config: Option.Option<ServerConfig.ServerConfig["Service"]>,
): boolean {
  if (process.env.MTALK_FLEET_SETTINGS_ALLOW_DEV === "1") return false;
  if (Option.isNone(config)) return true;
  if (config.value.devUrl !== undefined) return true;
  return NodePath.resolve(config.value.stateDir) !== defaultStateDir();
}

function emptyPersistedState(): PersistedFleetSettingsState {
  return {
    version: 1,
    repoFullName: null,
    repositoryId: null,
    joinedRepoFullName: null,
    remoteSha: null,
    lastSyncedAt: null,
    remoteServerEntries: {},
    appliedFromFleetValues: {},
    acceptedDestructiveCleanup: false,
    localOverrides: [],
    pendingWrites: {},
    joinConflicts: [],
  };
}

function readLocalStateSync(filePath: string): PersistedFleetSettingsState {
  try {
    if (!NodeFS.existsSync(filePath)) return emptyPersistedState();
    const raw = JSON.parse(
      NodeFS.readFileSync(filePath, "utf8"),
    ) as Partial<PersistedFleetSettingsState>;
    if (raw.version !== 1) return emptyPersistedState();
    const localOverrides = Array.isArray(raw.localOverrides)
      ? raw.localOverrides.filter(
          (k): k is FleetServerSettingEntryKey =>
            typeof k === "string" && isFleetServerSettingEntryKey(k),
        )
      : [];
    const filterEntries = (input: unknown): Record<string, FleetSettingEntry> => {
      if (!input || typeof input !== "object" || Array.isArray(input)) return {};
      const out: Record<string, FleetSettingEntry> = {};
      for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
        if (
          v &&
          typeof v === "object" &&
          !Array.isArray(v) &&
          typeof (v as { updatedAt?: unknown }).updatedAt === "string" &&
          Number.isFinite(Date.parse((v as { updatedAt: string }).updatedAt)) &&
          typeof (v as { by?: unknown }).by === "string" &&
          (v as { by: string }).by.trim().length > 0
        ) {
          out[k] = v as FleetSettingEntry;
        }
      }
      return out;
    };
    const appliedFromFleetValues =
      raw.appliedFromFleetValues &&
      typeof raw.appliedFromFleetValues === "object" &&
      !Array.isArray(raw.appliedFromFleetValues)
        ? { ...(raw.appliedFromFleetValues as Record<string, unknown>) }
        : {};
    const joinConflicts = Array.isArray(raw.joinConflicts)
      ? raw.joinConflicts.filter(
          (c): c is FleetSettingsJoinConflict =>
            Boolean(c) &&
            typeof c === "object" &&
            typeof c.entryKey === "string" &&
            isFleetServerSettingEntryKey(c.entryKey) &&
            typeof c.destructive === "boolean",
        )
      : [];
    return {
      version: 1,
      repositoryId: typeof raw.repositoryId === "number" ? raw.repositoryId : null,
      repoFullName: typeof raw.repoFullName === "string" ? raw.repoFullName : null,
      joinedRepoFullName:
        typeof raw.joinedRepoFullName === "string" ? raw.joinedRepoFullName : null,
      remoteSha: typeof raw.remoteSha === "string" ? raw.remoteSha : null,
      lastSyncedAt: typeof raw.lastSyncedAt === "string" ? raw.lastSyncedAt : null,
      remoteServerEntries: filterEntries(raw.remoteServerEntries),
      appliedFromFleetValues,
      acceptedDestructiveCleanup: raw.acceptedDestructiveCleanup === true,
      localOverrides: [...new Set(localOverrides)],
      pendingWrites: filterEntries(raw.pendingWrites),
      joinConflicts,
    };
  } catch {
    return emptyPersistedState();
  }
}

function writeLocalStateAtomicallySync(
  filePath: string,
  state: PersistedFleetSettingsState,
  nowMs: number,
): void {
  const dir = NodePath.dirname(filePath);
  NodeFS.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${nowMs}.tmp`;
  NodeFS.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  NodeFS.renameSync(tmpPath, filePath);
}

export interface FleetSettingsServiceDeps {
  readonly readRemoteFile?: (repo: FleetSettingsRepo) => Promise<FleetSettingsFileRead>;
  readonly saveRemoteFile?: typeof saveFleetSettingsFile;
  readonly pokePeer?: (input: {
    readonly peer: VeloPublishedEnvironment;
    readonly sha: string | null;
  }) => Effect.Effect<void>;
  readonly readRawPersisted?: () => Effect.Effect<ServerSettingsModule.RawPersistedSettingsRead>;
  readonly flushDebounceMs?: number;
  readonly stateFilePath?: string;
  readonly devServerBlockedOverride?: boolean;
  readonly skipStartupSync?: boolean;
}

export interface FleetSettingsServiceShape {
  readonly getSnapshot: () => Effect.Effect<FleetSettingsSnapshot, FleetSettingsError>;
  readonly syncNow: () => Effect.Effect<FleetSettingsSnapshot, FleetSettingsError>;
  readonly setOverride: (
    input: FleetSettingsSetOverrideInput,
  ) => Effect.Effect<FleetSettingsSnapshot, FleetSettingsError>;
  readonly reset: (
    input: FleetSettingsResetInput,
  ) => Effect.Effect<FleetSettingsSnapshot, FleetSettingsError>;
  readonly resolveJoin: (
    input: FleetSettingsResolveJoinInput,
  ) => Effect.Effect<FleetSettingsSnapshot, FleetSettingsError>;
  readonly handlePoke: (input: { readonly sha?: string | null }) => Effect.Effect<void>;
  readonly isKeyLocallyOverridden: (entryKey: FleetServerSettingEntryKey) => Effect.Effect<boolean>;
  readonly snapshotChanges: Stream.Stream<FleetSettingsSnapshot>;
}

export class FleetSettingsService extends Context.Service<
  FleetSettingsService,
  FleetSettingsServiceShape
>()("t3/velo/fleetSettings/FleetSettingsService") {}

export const make = Effect.fn("FleetSettingsService.make")(function* (
  deps: FleetSettingsServiceDeps = {},
) {
  const record = yield* FleetDiagnostics.recorder;
  const fleet = yield* Effect.serviceOption(FleetService.FleetService);
  const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fsOpt = yield* Effect.serviceOption(FileSystem.FileSystem);
  const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
  const profileOpt = yield* Effect.serviceOption(FleetProfileService.FleetProfileService);
  const powerMonitorOpt = yield* Effect.serviceOption(HostPowerMonitor.HostPowerMonitor);

  const devServerBlocked =
    deps.devServerBlockedOverride ?? isFleetSettingsDevIsolatedServer(serverConfigOpt);
  const stateDir = Option.isSome(serverConfigOpt)
    ? serverConfigOpt.value.stateDir
    : defaultStateDir();
  const stateFilePath =
    deps.stateFilePath ??
    NodePath.join(
      stateDir,
      pickStateFilename(
        (name) => NodeFS.existsSync(NodePath.join(stateDir, name)),
        LOCAL_STATE_FILENAME,
        LEGACY_FLEET_SETTINGS_FILENAME,
      ),
    );
  const flushDebounceMs = deps.flushDebounceMs ?? DEFAULT_FLUSH_DEBOUNCE_MS;
  const readRemote = deps.readRemoteFile ?? ((repo) => readFleetSettingsFile(repo));
  const saveRemote =
    deps.saveRemoteFile ??
    ((repo, pending, options) => saveFleetSettingsFile(repo, pending, options));

  const readRawPersisted: () => Effect.Effect<ServerSettingsModule.RawPersistedSettingsRead> =
    deps.readRawPersisted ??
    (() =>
      Option.isSome(serverConfigOpt) && Option.isSome(fsOpt)
        ? ServerSettingsModule.readRawPersistedSettings.pipe(
            Effect.provideService(ServerConfig.ServerConfig, serverConfigOpt.value),
            Effect.provideService(FileSystem.FileSystem, fsOpt.value),
          )
        : Effect.succeed({
            status: "missing" as const,
          } satisfies ServerSettingsModule.RawPersistedSettingsRead));

  const initialState = devServerBlocked ? emptyPersistedState() : readLocalStateSync(stateFilePath);

  const stateRef = yield* Ref.make<PersistedFleetSettingsState>(initialState);
  const pausedReasonRef = yield* Ref.make<string | null>(null);
  const lastErrorRef = yield* Ref.make<string | null>(null);
  // Monotonic per-key edit counter so pulls never overwrite edits made while a network request ran.
  const localWriteSeqRef = yield* Ref.make<Readonly<Record<string, number>>>({});
  // Separate locks: networkSemaphore serializes GitHub I/O; stateLock stays fast & non-blocking.
  const networkSemaphore = yield* Semaphore.make(1);
  const stateLock = yield* Semaphore.make(1);
  const flushFiberRef = yield* Ref.make<Option.Option<Fiber.Fiber<void, never>>>(Option.none());
  const pokeStateRef = yield* Ref.make<{
    readonly running: boolean;
    readonly pendingSha: string | null | undefined;
  }>({ running: false, pendingSha: undefined });
  const bgScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(bgScope, Exit.void));

  const snapshotRef = yield* SubscriptionRef.make<FleetSettingsSnapshot>({
    fleetConnected: false,
    writable: false,
    devServerBlocked,
    pausedReason: null,
    configRepoFullName: initialState.repoFullName,
    lastSyncedAt: initialState.lastSyncedAt,
    lastError: null,
    pendingPushCount: Object.keys(initialState.pendingWrites).length,
    overrideKeys: [...initialState.localOverrides],
    entries: {},
    joinConflicts: [...initialState.joinConflicts],
  });

  const getAuthContext = (): Effect.Effect<FleetProfileService.FleetSettingsAuthContext | null> =>
    Option.isSome(profileOpt) && profileOpt.value.getFleetSettingsContext
      ? profileOpt.value.getFleetSettingsContext()
      : Effect.succeed(null);

  const getReadOnlyAuthState =
    (): Effect.Effect<FleetProfileService.FleetSettingsAuthContext | null> =>
      Option.isSome(profileOpt)
        ? profileOpt.value.getFleetSettingsState
          ? profileOpt.value.getFleetSettingsState()
          : profileOpt.value.getFleetSettingsContext
            ? profileOpt.value.getFleetSettingsContext()
            : Effect.succeed(null)
        : Effect.succeed(null);

  const checkFence = (
    ctx: FleetProfileService.FleetSettingsAuthContext,
  ): Effect.Effect<boolean> => {
    if (!Option.isSome(profileOpt) || !ctx.fence || !ctx.configRepo) {
      return Effect.succeed(false);
    }
    return Effect.gen(function* () {
      const stillValid = yield* profileOpt.value.checkAuthFence(ctx.fence!);
      if (!stillValid) return false;
      const latest = yield* getReadOnlyAuthState();
      return (
        latest !== null &&
        latest.fleetConnected &&
        !latest.removedFromFleet &&
        latest.configRepo?.fullName === ctx.configRepo!.fullName
      );
    });
  };

  const persistLocalState = Effect.fn("FleetSettingsService.persistLocalState")(function* (
    next: PersistedFleetSettingsState,
  ) {
    yield* Ref.set(stateRef, next);
    if (!devServerBlocked) {
      const nowMs = yield* Clock.currentTimeMillis;
      yield* Effect.try({
        try: () => writeLocalStateAtomicallySync(stateFilePath, next, nowMs),
        catch: (cause) =>
          new FleetSettingsError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      }).pipe(
        Effect.catch((error) =>
          record({ stage: "settings-local", result: "error" }).pipe(
            Effect.andThen(
              Effect.logWarning("failed to write velo-fleet-settings.json", {
                message: error.message,
              }),
            ),
          ),
        ),
      );
    }
  });

  const buildSnapshot = Effect.fn("FleetSettingsService.buildSnapshot")(function* () {
    const [state, pausedReason, lastError, ctx, currentSettings] = yield* Effect.all([
      Ref.get(stateRef),
      Ref.get(pausedReasonRef),
      Ref.get(lastErrorRef),
      getReadOnlyAuthState(),
      serverSettings.getSettings.pipe(Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS)),
    ]);

    const fleetConnected = !devServerBlocked && (ctx?.fleetConnected ?? false);
    const writable = !devServerBlocked && (ctx?.writable ?? false);
    const effectivePaused =
      pausedReason ?? (ctx?.removedFromFleet ? "This Mac was removed from the fleet." : null);

    const overrideSet = new Set(state.localOverrides);
    const conflictByKey = new Map(state.joinConflicts.map((c) => [c.entryKey, c]));
    const entries: Record<string, FleetSettingKeyState> = {};

    for (const entryKey of FLEET_SERVER_SETTING_ENTRY_KEYS) {
      const pending = state.pendingWrites[entryKey];
      const remote = state.remoteServerEntries[entryKey];
      const conflict = conflictByKey.get(entryKey);

      if (conflict) {
        entries[entryKey] = {
          status: "pending-join",
          fleetValue: remote?.value ?? conflict.fleetValue,
          ...(remote ? { fleetUpdatedAt: remote.updatedAt, fleetBy: remote.by } : {}),
          localValue: conflict.localValue,
          pendingSync: pending !== undefined,
        };
        continue;
      }

      if (overrideSet.has(entryKey)) {
        entries[entryKey] = {
          status: "local-override",
          ...(remote
            ? { fleetValue: remote.value, fleetUpdatedAt: remote.updatedAt, fleetBy: remote.by }
            : {}),
          pendingSync: false,
        };
        continue;
      }

      if (remote) {
        const decoded = decodeFleetEntryValue(entryKey, remote.value);
        if (
          Option.isSome(decoded) &&
          !isProviderScopedEntryCompatible(entryKey, decoded.value, currentSettings, remote.driver)
        ) {
          entries[entryKey] = {
            status: "not-applicable",
            fleetValue: decoded.value,
            fleetUpdatedAt: remote.updatedAt,
            fleetBy: remote.by,
            pendingSync: false,
          };
          continue;
        }
      }

      entries[entryKey] = {
        status: "fleet",
        ...(remote
          ? { fleetValue: remote.value, fleetUpdatedAt: remote.updatedAt, fleetBy: remote.by }
          : {}),
        pendingSync: pending !== undefined,
      };
    }

    const snapshot: FleetSettingsSnapshot = {
      fleetConnected,
      writable,
      devServerBlocked,
      pausedReason: effectivePaused,
      configRepoFullName: fleetConnected ? (ctx?.configRepo?.fullName ?? state.repoFullName) : null,
      lastSyncedAt: state.lastSyncedAt,
      lastError,
      pendingPushCount: Object.keys(state.pendingWrites).length,
      overrideKeys: [...state.localOverrides],
      entries,
      joinConflicts: [...state.joinConflicts],
    };
    yield* SubscriptionRef.set(snapshotRef, snapshot);
    return snapshot;
  });

  const getLocalKeyRevisions = (): Effect.Effect<Readonly<Record<string, number>> | undefined> =>
    serverSettings.getLocalKeyRevisions ? serverSettings.getLocalKeyRevisions : Effect.undefined;

  const applyFromFleet = (
    patch: ServerSettingsPatch,
    expectedKeyRevisions?: Readonly<Record<string, number>>,
  ) =>
    serverSettings.updateSettingsFromFleet
      ? serverSettings.updateSettingsFromFleet(
          patch,
          expectedKeyRevisions !== undefined ? { expectedKeyRevisions } : undefined,
        )
      : serverSettings.updateSettings(patch);

  interface LocalApplyGuard {
    readonly seq: Readonly<Record<string, number>>;
    readonly keyRevisions: Readonly<Record<string, number>> | undefined;
  }

  /**
   * Caller must hold `stateLock`. Applies decoded Fleet entries fenced per raw key against
   * concurrent local writes via `ServerSettingsService.getLocalKeyRevisions`.
   */
  const applyEntriesToLocalLocked = Effect.fn("FleetSettingsService.applyEntriesToLocalLocked")(
    function* (
      items: ReadonlyArray<{
        readonly entryKey: FleetServerSettingEntryKey;
        readonly decodedValue: unknown;
        readonly driver?: string;
      }>,
      guard?: LocalApplyGuard,
    ): Effect.fn.Return<{ readonly intervened: boolean }> {
      if (items.length === 0) return { intervened: false };
      const expectedKeyRevs =
        guard !== undefined ? guard.keyRevisions : yield* getLocalKeyRevisions();
      const currentKeyRevsBefore = yield* getLocalKeyRevisions();
      const currentSeq = yield* Ref.get(localWriteSeqRef);
      const state = yield* Ref.get(stateRef);
      const current = yield* serverSettings.getSettings.pipe(
        Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS),
      );
      const individualPatches: Array<{
        readonly entryKey: FleetServerSettingEntryKey;
        readonly decodedValue: unknown;
        readonly patch: ServerSettingsPatch;
      }> = [];
      const combinedPatch: Record<string, unknown> = {};
      const nextAppliedValues = { ...state.appliedFromFleetValues };
      let appliedChanged = false;
      let applied = 0;
      let failed = 0;
      let intervened = false;

      const patchKeysRaced = (
        patch: ServerSettingsPatch,
        afterRevs: Readonly<Record<string, number>> | undefined,
      ): boolean => {
        if (expectedKeyRevs === undefined || afterRevs === undefined) return false;
        return Object.keys(patch).some((rawKey) => {
          const slot = rawServerSettingKeyToFleetEntryKey(rawKey) ?? rawKey;
          return (afterRevs[slot] ?? 0) !== (expectedKeyRevs[slot] ?? 0);
        });
      };

      for (const item of items) {
        if (guard !== undefined) {
          if ((currentSeq[item.entryKey] ?? 0) !== (guard.seq[item.entryKey] ?? 0)) {
            intervened = true;
            continue;
          }
          if (state.pendingWrites[item.entryKey] !== undefined) continue;
          if (state.localOverrides.includes(item.entryKey)) continue;
        }
        if (isFleetEntryManagedLocked(item.entryKey, serverSettings.managedPolicy)) continue;
        if (
          !isProviderScopedEntryCompatible(item.entryKey, item.decodedValue, current, item.driver)
        ) {
          continue;
        }
        const localVal = extractFleetEntryValue(item.entryKey, current);
        if (sameFleetJsonValue(localVal, item.decodedValue)) {
          if (!sameFleetJsonValue(nextAppliedValues[item.entryKey], item.decodedValue)) {
            nextAppliedValues[item.entryKey] = item.decodedValue;
            appliedChanged = true;
          }
          continue;
        }
        const entryPatch = buildPatchForFleetEntry(item.entryKey, item.decodedValue, current);
        if (Object.keys(entryPatch).length === 0) continue;
        if (patchKeysRaced(entryPatch, currentKeyRevsBefore)) {
          intervened = true;
          continue;
        }
        individualPatches.push({
          entryKey: item.entryKey,
          decodedValue: item.decodedValue,
          patch: entryPatch,
        });
        Object.assign(combinedPatch, entryPatch);
      }

      if (individualPatches.length > 0) {
        const batchExit = yield* Effect.exit(
          applyFromFleet(combinedPatch as ServerSettingsPatch, expectedKeyRevs),
        );
        const revsAfterBatch = yield* getLocalKeyRevisions();
        if (Exit.isSuccess(batchExit)) {
          for (const item of individualPatches) {
            if (patchKeysRaced(item.patch, revsAfterBatch)) {
              intervened = true;
              continue;
            }
            nextAppliedValues[item.entryKey] = item.decodedValue;
            appliedChanged = true;
            applied++;
          }
        } else {
          for (const item of individualPatches) {
            const singleExit = yield* Effect.exit(applyFromFleet(item.patch, expectedKeyRevs));
            const revsAfterSingle = yield* getLocalKeyRevisions();
            if (patchKeysRaced(item.patch, revsAfterSingle)) {
              intervened = true;
              continue;
            }
            if (Exit.isSuccess(singleExit)) {
              nextAppliedValues[item.entryKey] = item.decodedValue;
              appliedChanged = true;
              applied++;
            } else {
              failed++;
              yield* Effect.logWarning("skipped fleet setting entry on apply", {
                entryKey: item.entryKey,
              });
            }
          }
        }
      }

      if (appliedChanged) {
        const latestState = yield* Ref.get(stateRef);
        yield* persistLocalState({
          ...latestState,
          appliedFromFleetValues: nextAppliedValues,
        });
      }
      if (applied || failed || intervened) {
        yield* record({
          stage: "settings-apply",
          result: failed ? "error" : intervened ? "stale" : "ok",
          applied,
          failed,
        });
      }
      return { intervened };
    },
  );

  const applyEntriesToLocal = Effect.fn("FleetSettingsService.applyEntriesToLocal")(function* (
    items: ReadonlyArray<{
      readonly entryKey: FleetServerSettingEntryKey;
      readonly decodedValue: unknown;
      readonly driver?: string;
    }>,
    guard?: LocalApplyGuard,
  ): Effect.fn.Return<{ readonly intervened: boolean }> {
    if (items.length === 0) return { intervened: false };
    return yield* stateLock.withPermits(1)(applyEntriesToLocalLocked(items, guard));
  });

  const pokePeersInBackground = (
    ctx: FleetProfileService.FleetSettingsAuthContext,
    sha: string | null,
  ) => {
    const peers = ctx.environments.filter(
      (env) => env.environmentId !== ctx.localEnvironmentId && env.endpoints.length > 0,
    );
    if (peers.length === 0) return Effect.void;
    const pokeOne = deps.pokePeer ?? Option.getOrNull(fleet)?.notifySettings;
    if (!pokeOne) return Effect.void;
    return Effect.forEach(peers, (peer) => pokeOne({ peer, sha }).pipe(Effect.ignore), {
      concurrency: 4,
      discard: true,
    }).pipe(Effect.forkIn(bgScope), Effect.asVoid);
  };

  const cancelScheduledFlush = Effect.fn("FleetSettingsService.cancelScheduledFlush")(function* () {
    const prevFiber = yield* Ref.getAndSet(flushFiberRef, Option.none());
    if (Option.isSome(prevFiber)) {
      yield* Fiber.interrupt(prevFiber.value).pipe(Effect.ignore);
    }
  });

  const handleRepoOrAuthTransition = Effect.fn("FleetSettingsService.handleRepoOrAuthTransition")(
    function* (ctx: FleetProfileService.FleetSettingsAuthContext | null) {
      return yield* stateLock.withPermits(1)(
        Effect.gen(function* () {
          const state = yield* Ref.get(stateRef);
          if (!ctx || !ctx.fleetConnected || ctx.removedFromFleet || !ctx.configRepo) {
            yield* cancelScheduledFlush();
            if (
              Object.keys(state.pendingWrites).length > 0 ||
              state.joinConflicts.length > 0 ||
              state.repoFullName !== null ||
              state.joinedRepoFullName !== null ||
              state.acceptedDestructiveCleanup
            ) {
              yield* persistLocalState({
                ...state,
                repoFullName: null,
                repositoryId: null,
                joinedRepoFullName: null,
                remoteSha: null,
                remoteServerEntries: {},
                acceptedDestructiveCleanup: false,
                pendingWrites: {},
                joinConflicts: [],
              });
            }
            return false;
          }

          if (
            state.repoFullName !== null &&
            (state.repoFullName !== ctx.configRepo.fullName ||
              (state.repositoryId !== null && state.repositoryId !== ctx.configRepo.repositoryId))
          ) {
            // Repo switched: clear remote cache & pending queue while keeping appliedFromFleetValues
            // so the old repo's materialized values are not misclassified as local customizations.
            yield* cancelScheduledFlush();
            yield* persistLocalState({
              ...state,
              repoFullName: ctx.configRepo.fullName,
              repositoryId: ctx.configRepo.repositoryId ?? null,
              joinedRepoFullName: null,
              remoteSha: null,
              lastSyncedAt: null,
              remoteServerEntries: {},
              acceptedDestructiveCleanup: false,
              pendingWrites: {},
              joinConflicts: [],
            });
          }
          return true;
        }),
      );
    },
  );

  /** Applies remote entries that should update local settings, routing unseen destructive cleanup to D3. */
  const reconcileRemoteEntriesLocked = Effect.fn(
    "FleetSettingsService.reconcileRemoteEntriesLocked",
  )(function* (remoteEntries: Readonly<Record<string, FleetSettingEntry>>, guard: LocalApplyGuard) {
    const [state, currentSettings] = yield* Effect.all([
      Ref.get(stateRef),
      serverSettings.getSettings.pipe(Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS)),
    ]);
    const overrideSet = new Set(state.localOverrides);
    const conflictSet = new Set(state.joinConflicts.map((c) => c.entryKey));
    const toApply: Array<{
      readonly entryKey: FleetServerSettingEntryKey;
      readonly decodedValue: unknown;
      readonly driver?: string;
    }> = [];
    const newConflicts: FleetSettingsJoinConflict[] = [];

    for (const [rawKey, remoteEntry] of Object.entries(remoteEntries)) {
      if (!isFleetServerSettingEntryKey(rawKey)) continue;
      if (overrideSet.has(rawKey) || conflictSet.has(rawKey)) continue;
      const pending = state.pendingWrites[rawKey];
      if (pending && compareFleetEntries(pending, remoteEntry) > 0) continue;
      const decoded = decodeFleetEntryValue(rawKey, remoteEntry.value);
      if (Option.isNone(decoded)) continue;

      if (
        FLEET_DESTRUCTIVE_ENTRY_KEYS.has(rawKey) &&
        !state.acceptedDestructiveCleanup &&
        isCleanupEntryDestructive(decoded.value)
      ) {
        const localVal = extractFleetEntryValue(rawKey, currentSettings);
        if (!isCleanupEntryDestructive(localVal) && !sameFleetJsonValue(localVal, decoded.value)) {
          newConflicts.push({
            entryKey: rawKey,
            destructive: true,
            localValue: localVal,
            fleetValue: decoded.value,
          });
          continue;
        }
      }

      toApply.push({
        entryKey: rawKey,
        decodedValue: decoded.value,
        ...(remoteEntry.driver !== undefined ? { driver: remoteEntry.driver } : {}),
      });
    }

    if (newConflicts.length > 0) {
      yield* stateLock.withPermits(1)(
        Effect.gen(function* () {
          const latest = yield* Ref.get(stateRef);
          const existing = new Set(latest.joinConflicts.map((c) => c.entryKey));
          const merged = [
            ...latest.joinConflicts,
            ...newConflicts.filter((c) => !existing.has(c.entryKey)),
          ];
          yield* persistLocalState({ ...latest, joinConflicts: merged });
        }),
      );
    }

    return yield* applyEntriesToLocal(toApply, guard);
  });

  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());

  const makeBeforeWriteFence =
    (ctx: FleetProfileService.FleetSettingsAuthContext): (() => Promise<boolean>) =>
    () =>
      runPromise(
        Effect.gen(function* () {
          if (!(yield* checkFence(ctx))) return false;
          const validate = Option.getOrNull(profileOpt)?.validateSettingsAccess;
          return validate ? yield* validate(ctx) : true;
        }),
      );

  const makeFilterSeedBeforeWrite =
    (
      ctx: FleetProfileService.FleetSettingsAuthContext,
    ): ((
      currentSeed: Readonly<Record<string, FleetSettingEntry>>,
    ) => Promise<Readonly<Record<string, FleetSettingEntry>> | null>) =>
    (currentSeed) =>
      runPromise(
        Effect.gen(function* () {
          if (!(yield* checkFence(ctx))) return null;
          const latest = yield* Ref.get(stateRef);
          const overrideSet = new Set<string>(latest.localOverrides);
          const filtered: Record<string, FleetSettingEntry> = {};
          for (const [key, entry] of Object.entries(currentSeed)) {
            if (overrideSet.has(key)) continue;
            filtered[key] = entry;
          }
          return filtered;
        }),
      );

  const makeFilterPendingBeforeWrite =
    (
      ctx: FleetProfileService.FleetSettingsAuthContext,
    ): ((
      currentPending: Readonly<Record<string, FleetSettingEntry>>,
    ) => Promise<Readonly<Record<string, FleetSettingEntry>> | null>) =>
    (currentPending) =>
      runPromise(
        Effect.gen(function* () {
          if (!(yield* checkFence(ctx))) return null;
          const latest = yield* Ref.get(stateRef);
          const overrideSet = new Set<string>(latest.localOverrides);
          const filtered: Record<string, FleetSettingEntry> = {};
          for (const [key, entry] of Object.entries(currentPending)) {
            if (overrideSet.has(key)) continue;
            if (latest.pendingWrites[key]?.updatedAt !== entry.updatedAt) continue;
            filtered[key] = entry;
          }
          return filtered;
        }),
      );

  type FlushOutcome =
    | {
        readonly status: "saved";
        readonly sha: string | null;
        readonly server: Record<string, FleetSettingEntry>;
      }
    | { readonly status: "noop" }
    | { readonly status: "fenced" }
    | { readonly status: "error" };

  const flushPendingNetwork = Effect.fn("FleetSettingsService.flushPendingNetwork")(function* (
    ctx: FleetProfileService.FleetSettingsAuthContext,
    initialRead?: FleetSettingsFileRead,
  ): Effect.fn.Return<FlushOutcome> {
    if (!ctx.accessToken || !ctx.configRepo) return { status: "noop" };
    const [state, pullStartSeq, pullStartKeyRevs] = yield* Effect.all([
      Ref.get(stateRef),
      Ref.get(localWriteSeqRef),
      getLocalKeyRevisions(),
    ]);
    const pullGuard: LocalApplyGuard = { seq: pullStartSeq, keyRevisions: pullStartKeyRevs };
    const pendingEntries = { ...state.pendingWrites };
    if (Object.keys(pendingEntries).length === 0) return { status: "noop" };

    const flushedTimestamps = new Map(
      Object.entries(pendingEntries).map(([k, entry]) => [k, entry.updatedAt] as const),
    );
    const repo: FleetSettingsRepo = {
      accessToken: ctx.accessToken,
      owner: ctx.configRepo.owner,
      repo: ctx.configRepo.repo,
    };

    const writeResult = yield* Effect.tryPromise({
      try: () =>
        saveRemote(repo, pendingEntries, {
          ...(initialRead ? { initialRead } : {}),
          beforeWrite: makeBeforeWriteFence(ctx),
          filterPendingBeforeWrite: makeFilterPendingBeforeWrite(ctx),
        }),
      catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
    }).pipe(Effect.result);

    if (writeResult._tag === "Failure") {
      yield* record({ stage: "settings-write", result: "error", pending: flushedTimestamps.size });
      yield* Ref.set(lastErrorRef, `Could not push fleet settings: ${writeResult.failure}`);
      return { status: "error" };
    }
    if (writeResult.success.status === "aborted-fence" || !(yield* checkFence(ctx))) {
      yield* record({ stage: "settings-write", result: "stale", pending: flushedTimestamps.size });
      return { status: "fenced" };
    }
    if (writeResult.success.status !== "saved") return { status: "noop" };

    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const saved = writeResult.success;

    yield* stateLock.withPermits(1)(
      Effect.gen(function* () {
        const latestState = yield* Ref.get(stateRef);
        const remainingPending: Record<string, FleetSettingEntry> = {};
        for (const [k, entry] of Object.entries(latestState.pendingWrites)) {
          if (flushedTimestamps.get(k) !== entry.updatedAt) {
            remainingPending[k] = entry;
          }
        }
        yield* persistLocalState({
          ...latestState,
          repoFullName: ctx.configRepo!.fullName,
          repositoryId: ctx.configRepo!.repositoryId ?? null,
          lastSyncedAt: nowIso,
          remoteServerEntries: saved.doc.server,
          pendingWrites: remainingPending,
        });
      }),
    );
    yield* Ref.set(lastErrorRef, null);

    // Apply any newer remote entries merged during the write; advance remoteSha only if no race intervened.
    if (yield* checkFence(ctx)) {
      const reconcileResult = yield* reconcileRemoteEntriesLocked(saved.doc.server, pullGuard);
      if (!reconcileResult.intervened && (yield* checkFence(ctx))) {
        yield* stateLock.withPermits(1)(
          Effect.gen(function* () {
            const latestState = yield* Ref.get(stateRef);
            yield* persistLocalState({ ...latestState, remoteSha: saved.sha });
          }),
        );
      }
    }

    yield* record({
      stage: "settings-write",
      result: saved.written ? "ok" : "unchanged",
      pending: Object.keys((yield* Ref.get(stateRef)).pendingWrites).length,
    });
    if (saved.written && (yield* checkFence(ctx))) {
      yield* pokePeersInBackground(ctx, saved.sha);
    }
    return { status: "saved", sha: saved.sha, server: saved.doc.server };
  });

  const runJoinFlowNetwork = Effect.fn("FleetSettingsService.runJoinFlowNetwork")(function* (
    ctx: FleetProfileService.FleetSettingsAuthContext,
    initialRemote: FleetSettingsFileRead,
    rawRead: ServerSettingsModule.RawPersistedSettingsRead,
    pullGuard: LocalApplyGuard,
  ): Effect.fn.Return<{ readonly ok: boolean }> {
    if (!ctx.configRepo || !ctx.accessToken) return { ok: false };
    const repo: FleetSettingsRepo = {
      accessToken: ctx.accessToken,
      owner: ctx.configRepo.owner,
      repo: ctx.configRepo.repo,
    };
    const localRawKeys = rawRead.status === "ok" ? rawRead.rawKeys : new Set<string>();
    const localSettings =
      rawRead.status === "ok"
        ? rawRead.settings
        : yield* serverSettings.getSettings.pipe(
            Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS),
          );

    let remote = initialRemote;
    for (let pass = 0; pass < 2; pass += 1) {
      if (!(yield* checkFence(ctx))) return { ok: false };

      const state = yield* Ref.get(stateRef);
      const nowMs = yield* Clock.currentTimeMillis;
      const plan = computeFirstJoinPlan({
        remoteExists: remote.exists,
        remoteServerEntries: remote.doc.server,
        localRawDiskKeys: localRawKeys,
        localSettings,
        existingOverrides: new Set(state.localOverrides),
        appliedFromFleetValues: state.appliedFromFleetValues,
        ...(serverSettings.managedPolicy ? { managedPolicy: serverSettings.managedPolicy } : {}),
        nowMs,
        by: ctx.localEnvironmentId,
      });

      yield* applyEntriesToLocal(
        plan.adoptFromRemote.map((item) => ({
          entryKey: item.entryKey,
          decodedValue: item.decodedValue,
          ...(item.entry.driver !== undefined ? { driver: item.entry.driver } : {}),
        })),
        pullGuard,
      );

      let nextRemoteEntries = remote.doc.server;
      let nextRemoteSha = remote.sha;
      let markJoined = remote.exists;
      const seedPending: Record<string, FleetSettingEntry> = {};
      let seedErrored = false;

      if (!remote.exists && Object.keys(plan.seedToRemote).length > 0) {
        const seedResult = yield* Effect.tryPromise({
          try: () =>
            saveRemote(repo, plan.seedToRemote, {
              seedOnlyIfMissing: true,
              beforeWrite: makeBeforeWriteFence(ctx),
              filterPendingBeforeWrite: makeFilterSeedBeforeWrite(ctx),
            }),
          catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
        }).pipe(Effect.result);

        if (seedResult._tag === "Failure") {
          seedErrored = true;
          yield* record({
            stage: "settings-write",
            result: "error",
            pending: Object.keys(plan.seedToRemote).length,
          });
          yield* Ref.set(lastErrorRef, `Could not seed fleet settings: ${seedResult.failure}`);
        } else if (seedResult.success.status === "aborted-fence") {
          return { ok: false };
        } else if (seedResult.success.status === "raced-with-existing") {
          remote = seedResult.success.existing;
          continue;
        } else {
          nextRemoteEntries = seedResult.success.doc.server;
          nextRemoteSha = seedResult.success.sha;
          markJoined = seedResult.success.written || seedResult.success.sha !== null;
          if (seedResult.success.written) {
            yield* pokePeersInBackground(ctx, nextRemoteSha);
          }
        }
      } else if (remote.exists && Object.keys(plan.seedToRemote).length > 0) {
        Object.assign(seedPending, plan.seedToRemote);
      }

      if (!(yield* checkFence(ctx))) return { ok: false };

      const nowIso = DateTime.formatIso(yield* DateTime.now);
      yield* stateLock.withPermits(1)(
        Effect.gen(function* () {
          const latest = yield* Ref.get(stateRef);
          const overrideSet = new Set<string>(latest.localOverrides);
          const filteredSeedPending: Record<string, FleetSettingEntry> = {};
          for (const [k, entry] of Object.entries(seedPending)) {
            if (!overrideSet.has(k)) filteredSeedPending[k] = entry;
          }
          const mergedPending = { ...filteredSeedPending, ...latest.pendingWrites };
          const filteredConflicts = plan.conflicts.filter((c) => !overrideSet.has(c.entryKey));
          yield* persistLocalState({
            ...latest,
            repoFullName: ctx.configRepo!.fullName,
            repositoryId: ctx.configRepo!.repositoryId ?? null,
            // Only mark joined when a remote file actually exists or was successfully seeded.
            joinedRepoFullName: markJoined ? ctx.configRepo!.fullName : latest.joinedRepoFullName,
            remoteSha: nextRemoteSha,
            lastSyncedAt: nowIso,
            remoteServerEntries: nextRemoteEntries,
            pendingWrites: mergedPending,
            joinConflicts: filteredConflicts,
          });
        }),
      );

      if (seedErrored) return { ok: false };

      const afterJoin = yield* Ref.get(stateRef);
      if (Object.keys(afterJoin.pendingWrites).length > 0 && markJoined) {
        const flushOutcome = yield* flushPendingNetwork(ctx);
        if (flushOutcome.status === "error" || flushOutcome.status === "fenced") {
          return { ok: false };
        }
      }
      return { ok: true };
    }
    return { ok: false };
  });

  const syncNowNetwork = Effect.fn("FleetSettingsService.syncNowNetwork")(function* () {
    if (devServerBlocked) return yield* buildSnapshot();
    const ctx = yield* getAuthContext();
    if (!(yield* handleRepoOrAuthTransition(ctx)) || !ctx || !ctx.configRepo || !ctx.accessToken) {
      return yield* buildSnapshot();
    }

    const validate = Option.getOrNull(profileOpt)?.validateSettingsAccess;
    if (validate) {
      const verified = yield* validate(ctx).pipe(Effect.result);
      if (verified._tag === "Failure") {
        yield* Ref.set(lastErrorRef, verified.failure.message);
        return yield* buildSnapshot();
      }
      if (!verified.success) return yield* buildSnapshot();
    }
    const rawRead = yield* readRawPersisted();
    if (rawRead.status === "error") {
      yield* record({ stage: "settings-local", result: "paused" });
      yield* Ref.set(pausedReasonRef, `Paused: settings.json is unreadable (${rawRead.reason}).`);
      return yield* buildSnapshot();
    }
    yield* Ref.set(pausedReasonRef, null);

    const [pullStartSeq, pullStartKeyRevs] = yield* Effect.all([
      Ref.get(localWriteSeqRef),
      getLocalKeyRevisions(),
    ]);
    const pullGuard: LocalApplyGuard = { seq: pullStartSeq, keyRevisions: pullStartKeyRevs };
    const repo: FleetSettingsRepo = {
      accessToken: ctx.accessToken,
      owner: ctx.configRepo.owner,
      repo: ctx.configRepo.repo,
    };
    const remoteRead = yield* Effect.tryPromise({
      try: () => readRemote(repo),
      catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
    }).pipe(Effect.result);

    if (remoteRead._tag === "Failure") {
      yield* record({ stage: "settings-read", result: "error" });
      yield* Ref.set(lastErrorRef, `Could not read fleet-settings.json: ${remoteRead.failure}`);
      return yield* buildSnapshot();
    }
    if (!(yield* checkFence(ctx))) return yield* buildSnapshot();

    const state = yield* Ref.get(stateRef);
    yield* record({
      stage: "settings-read",
      result: "ok",
      pending: Object.keys(state.pendingWrites).length,
    });
    if (state.joinedRepoFullName !== ctx.configRepo.fullName) {
      const joinResult = yield* runJoinFlowNetwork(ctx, remoteRead.success, rawRead, pullGuard);
      if (joinResult.ok) {
        yield* record({ stage: "settings-read", result: "joined" });
        yield* Ref.set(lastErrorRef, null);
      }
      return yield* buildSnapshot();
    }

    let effectiveRemote = remoteRead.success.doc.server;
    let effectiveSha = remoteRead.success.sha;
    let hadError = false;

    if (Object.keys(state.pendingWrites).length > 0) {
      const flushOutcome = yield* flushPendingNetwork(ctx, remoteRead.success);
      if (flushOutcome.status === "fenced") {
        return yield* buildSnapshot();
      }
      if (flushOutcome.status === "error") {
        hadError = true;
      } else if (flushOutcome.status === "saved") {
        effectiveRemote = flushOutcome.server;
        effectiveSha = flushOutcome.sha;
      }
    }

    if (!(yield* checkFence(ctx))) return yield* buildSnapshot();

    const reconcileResult = yield* reconcileRemoteEntriesLocked(effectiveRemote, pullGuard);

    if (!(yield* checkFence(ctx))) return yield* buildSnapshot();
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    yield* stateLock.withPermits(1)(
      Effect.gen(function* () {
        const latest = yield* Ref.get(stateRef);
        yield* persistLocalState({
          ...latest,
          repoFullName: ctx.configRepo!.fullName,
          repositoryId: ctx.configRepo!.repositoryId ?? null,
          // Keep previous remoteSha if a concurrent local edit raced the apply so pokes re-run cleanly.
          remoteSha: reconcileResult.intervened ? latest.remoteSha : effectiveSha,
          lastSyncedAt: nowIso,
          remoteServerEntries: effectiveRemote,
        });
      }),
    );
    if (!hadError) {
      yield* Ref.set(lastErrorRef, null);
    }
    return yield* buildSnapshot();
  });

  const scheduleDebouncedFlush = Effect.fn("FleetSettingsService.scheduleDebouncedFlush")(
    function* () {
      if (devServerBlocked) return;
      yield* cancelScheduledFlush();
      let selfFiber: Fiber.Fiber<void, never> | null = null;
      const fiber = yield* Effect.sleep(Duration.millis(flushDebounceMs)).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            // Clear our own ref before running transitions so we can never interrupt ourselves.
            yield* Ref.update(flushFiberRef, (current) =>
              Option.isSome(current) && current.value === selfFiber ? Option.none() : current,
            );
            yield* networkSemaphore.withPermits(1)(
              Effect.gen(function* () {
                const ctx = yield* getAuthContext();
                if (!(yield* handleRepoOrAuthTransition(ctx)) || !ctx || !ctx.configRepo) {
                  yield* buildSnapshot();
                  return;
                }
                const state = yield* Ref.get(stateRef);
                if (state.joinedRepoFullName !== ctx.configRepo.fullName) {
                  yield* syncNowNetwork();
                  return;
                }
                yield* flushPendingNetwork(ctx);
                yield* buildSnapshot();
              }),
            );
          }),
        ),
        Effect.ignoreCause({ log: true }),
        Effect.forkIn(bgScope),
      );
      selfFiber = fiber;
      yield* Ref.set(flushFiberRef, Option.some(fiber));
    },
  );

  const handleLocalPersistedWrite = Effect.fn("FleetSettingsService.handleLocalPersistedWrite")(
    function* (write: ServerSettingsModule.PersistedSettingsWrite) {
      if (write.source === "fleet" || devServerBlocked) return;
      const allChanged = detectChangedFleetEntries(write.patch, write.previous, write.next);
      // Disabling/modifying a local provider instance must not reset model selections across the fleet.
      const changedKeys =
        write.source === "provider-mutation"
          ? allChanged.filter((key) => !FLEET_PROVIDER_SCOPED_ENTRY_KEYS.has(key))
          : allChanged;
      if (changedKeys.length === 0) {
        if (
          write.source === "provider-mutation" ||
          "providerInstances" in write.patch ||
          "textGenerators" in write.patch
        ) {
          yield* buildSnapshot();
        }
        return;
      }

      const ctx = yield* getReadOnlyAuthState();
      if (!(yield* handleRepoOrAuthTransition(ctx)) || !ctx || !ctx.configRepo) return;

      const shouldSchedule = yield* stateLock.withPermits(1)(
        Effect.gen(function* () {
          const paused = yield* Ref.get(pausedReasonRef);
          const state = yield* Ref.get(stateRef);
          const overrideSet = new Set(state.localOverrides);
          let lastSeenMs = 0;
          for (const entry of [
            ...Object.values(state.remoteServerEntries),
            ...Object.values(state.pendingWrites),
          ]) {
            const ts = Date.parse(entry.updatedAt);
            if (Number.isFinite(ts) && ts > lastSeenMs) lastSeenMs = ts;
          }

          const nextPending = { ...state.pendingWrites };
          const nextAppliedValues = { ...state.appliedFromFleetValues };
          let nextConflicts = state.joinConflicts;
          const nowMs = yield* Clock.currentTimeMillis;
          let queuedAny = false;

          yield* Ref.update(localWriteSeqRef, (prev) => {
            const next = { ...prev };
            for (const entryKey of changedKeys) {
              next[entryKey] = (next[entryKey] ?? 0) + 1;
            }
            return next;
          });

          for (const entryKey of changedKeys) {
            delete nextAppliedValues[entryKey];
            if (overrideSet.has(entryKey)) continue;
            const rawVal = extractFleetEntryValue(entryKey, write.next);
            const decoded = decodeFleetEntryValue(entryKey, rawVal);
            if (Option.isNone(decoded)) continue;
            const updatedAt = mintFleetRevisionTimestamp(nowMs, lastSeenMs);
            lastSeenMs = Date.parse(updatedAt);
            const driver = resolveSelectionDriver(entryKey, decoded.value, write.next);
            nextPending[entryKey] = {
              value: decoded.value,
              updatedAt,
              by: ctx.localEnvironmentId,
              ...(driver !== undefined ? { driver } : {}),
            };
            if (nextConflicts.some((c) => c.entryKey === entryKey)) {
              nextConflicts = nextConflicts.filter((c) => c.entryKey !== entryKey);
            }
            queuedAny = true;
          }

          yield* persistLocalState({
            ...state,
            repoFullName: ctx.configRepo!.fullName,
            repositoryId: ctx.configRepo!.repositoryId ?? null,
            appliedFromFleetValues: nextAppliedValues,
            pendingWrites: nextPending,
            joinConflicts: nextConflicts,
          });
          return paused === null && queuedAny;
        }),
      );

      yield* buildSnapshot();
      if (!shouldSchedule) return;
      yield* record({
        stage: "settings-local",
        result: "queued",
        pending: Object.keys((yield* Ref.get(stateRef)).pendingWrites).length,
      });
      yield* scheduleDebouncedFlush();
    },
  );

  // Subscribe synchronously in bgScope BEFORE returning so zero early writes are missed.
  if (serverSettings.subscribePersistedWrites) {
    const writesStream = yield* serverSettings.subscribePersistedWrites.pipe(
      Scope.provide(bgScope),
    );
    yield* writesStream.pipe(
      Stream.runForEach((write) =>
        handleLocalPersistedWrite(write).pipe(Effect.ignoreCause({ log: true })),
      ),
      Effect.forkIn(bgScope),
    );
  }

  // Subscribe to FleetProfileService changes (5m syncs, sign-out, repo switch, removal/rejoin).
  if (Option.isSome(profileOpt)) {
    yield* profileOpt.value.fleetChanges.pipe(
      Stream.debounce(Duration.millis(250)),
      Stream.runForEach(() =>
        networkSemaphore
          .withPermits(1)(syncNowNetwork())
          .pipe(Effect.ignoreCause({ log: true })),
      ),
      Effect.forkIn(bgScope),
    );
  }

  // Catch up immediately on macOS wake (Desktop) when suspended transitions true -> false.
  if (Option.isSome(powerMonitorOpt)) {
    const wasSuspendedRef = yield* Ref.make(false);
    yield* powerMonitorOpt.value.streamChanges.pipe(
      Stream.runForEach((power) =>
        Effect.gen(function* () {
          const wasSuspended = yield* Ref.getAndSet(wasSuspendedRef, power.suspended);
          if (wasSuspended && !power.suspended) {
            yield* record({
              stage: "settings-wake",
              result: "retry",
              pending: Object.keys((yield* Ref.get(stateRef)).pendingWrites).length,
            });
            const state = yield* getReadOnlyAuthState();
            if (state?.fleetConnected && !state.writable && Option.isSome(profileOpt)) {
              yield* profileOpt.value.syncNow().pipe(Effect.ignore);
            }
            yield* networkSemaphore
              .withPermits(1)(syncNowNetwork())
              .pipe(Effect.ignoreCause({ log: true }), Effect.asVoid);
          }
        }),
      ),
      Effect.forkIn(bgScope),
    );
  }

  // Startup catch-up sync (non-blocking).
  if (!devServerBlocked && !deps.skipStartupSync) {
    yield* networkSemaphore
      .withPermits(1)(syncNowNetwork())
      .pipe(Effect.ignoreCause({ log: true }), Effect.asVoid, Effect.forkIn(bgScope));
  }

  const resetImpl = Effect.fn("FleetSettingsService.resetImpl")(function* (
    input: FleetSettingsResetInput,
  ) {
    const isBulk = input.entryKey === undefined;
    yield* stateLock.withPermits(1)(
      Effect.gen(function* () {
        const latest = yield* Ref.get(stateRef);
        const candidateKeys: readonly FleetServerSettingEntryKey[] = isBulk
          ? [...latest.localOverrides]
          : [input.entryKey!];

        const targetKeys: FleetServerSettingEntryKey[] = [];
        for (const key of candidateKeys) {
          if (
            isBulk &&
            FLEET_DESTRUCTIVE_ENTRY_KEYS.has(key) &&
            input.includeDestructive !== true
          ) {
            const remote = latest.remoteServerEntries[key];
            const decoded = remote ? decodeFleetEntryValue(key, remote.value) : Option.none();
            if (Option.isSome(decoded) && isCleanupEntryDestructive(decoded.value)) {
              continue;
            }
          }
          targetKeys.push(key);
        }

        const targetSet = new Set<string>(targetKeys);
        const items: Array<{
          readonly entryKey: FleetServerSettingEntryKey;
          readonly decodedValue: unknown;
          readonly driver?: string;
        }> = [];
        let acceptedDestructive = latest.acceptedDestructiveCleanup;

        for (const key of targetKeys) {
          const remote = latest.remoteServerEntries[key];
          if (!remote) {
            items.push({
              entryKey: key,
              decodedValue: defaultFleetEntryValue(key),
            });
            continue;
          }
          const decoded = decodeFleetEntryValue(key, remote.value);
          if (Option.isNone(decoded)) continue;
          if (FLEET_DESTRUCTIVE_ENTRY_KEYS.has(key) && isCleanupEntryDestructive(decoded.value)) {
            acceptedDestructive = true;
          }
          items.push({
            entryKey: key,
            decodedValue: decoded.value,
            ...(remote.driver !== undefined ? { driver: remote.driver } : {}),
          });
        }

        const nextPending = { ...latest.pendingWrites };
        for (const key of targetKeys) {
          delete nextPending[key];
        }
        yield* persistLocalState({
          ...latest,
          acceptedDestructiveCleanup: acceptedDestructive,
          localOverrides: latest.localOverrides.filter((k) => !targetSet.has(k)),
          pendingWrites: nextPending,
          joinConflicts: latest.joinConflicts.filter((c) => !targetSet.has(c.entryKey)),
        });
        // Apply under the same stateLock so concurrent setOverride + local edits cannot race it.
        yield* applyEntriesToLocalLocked(items);
      }),
    );

    return yield* buildSnapshot();
  });

  const setOverride: FleetSettingsServiceShape["setOverride"] = Effect.fn(
    "FleetSettingsService.setOverride",
  )(function* (input) {
    if (!input.override) {
      return yield* resetImpl({ entryKey: input.entryKey });
    }
    yield* stateLock.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* Ref.get(stateRef);
        const nextOverrides = state.localOverrides.includes(input.entryKey)
          ? state.localOverrides
          : [...state.localOverrides, input.entryKey];
        const nextPending = { ...state.pendingWrites };
        delete nextPending[input.entryKey];
        const nextConflicts = state.joinConflicts.filter((c) => c.entryKey !== input.entryKey);
        yield* persistLocalState({
          ...state,
          localOverrides: nextOverrides,
          pendingWrites: nextPending,
          joinConflicts: nextConflicts,
        });
      }),
    );
    return yield* buildSnapshot();
  });

  const reset: FleetSettingsServiceShape["reset"] = Effect.fn("FleetSettingsService.reset")(
    function* (input) {
      return yield* resetImpl(input);
    },
  );

  const resolveJoin: FleetSettingsServiceShape["resolveJoin"] = Effect.fn(
    "FleetSettingsService.resolveJoin",
  )(function* (input) {
    yield* stateLock.withPermits(1)(
      Effect.gen(function* () {
        const latest = yield* Ref.get(stateRef);
        if (latest.joinConflicts.length === 0) return;

        const nextOverrideSet = new Set(latest.localOverrides);
        const items: Array<{
          readonly entryKey: FleetServerSettingEntryKey;
          readonly decodedValue: unknown;
          readonly driver?: string;
        }> = [];
        let acceptedDestructive = latest.acceptedDestructiveCleanup;

        for (const conflict of latest.joinConflicts) {
          if (
            input.choice === "keep-local" ||
            (conflict.destructive && input.includeDestructive !== true)
          ) {
            if (isFleetServerSettingEntryKey(conflict.entryKey)) {
              nextOverrideSet.add(conflict.entryKey);
            }
            continue;
          }
          if (!isFleetServerSettingEntryKey(conflict.entryKey)) continue;
          const remote = latest.remoteServerEntries[conflict.entryKey];
          const latestRaw = remote ? remote.value : conflict.fleetValue;
          const decoded = decodeFleetEntryValue(conflict.entryKey, latestRaw);
          if (Option.isSome(decoded)) {
            if (conflict.destructive) acceptedDestructive = true;
            items.push({
              entryKey: conflict.entryKey,
              decodedValue: decoded.value,
              ...(remote?.driver !== undefined ? { driver: remote.driver } : {}),
            });
          }
        }

        yield* persistLocalState({
          ...latest,
          acceptedDestructiveCleanup: acceptedDestructive,
          localOverrides: [...nextOverrideSet],
          joinConflicts: [],
        });
        if (items.length > 0) {
          yield* applyEntriesToLocalLocked(items);
        }
      }),
    );

    return yield* buildSnapshot();
  });

  const handlePoke: FleetSettingsServiceShape["handlePoke"] = Effect.fn(
    "FleetSettingsService.handlePoke",
  )(function* (input) {
    if (devServerBlocked) return;
    const state = yield* Ref.get(stateRef);
    if (input.sha && state.remoteSha === input.sha) {
      yield* record({ stage: "settings-poke", result: "unchanged" });
      return;
    }

    // Atomically claim the poke worker and loop until no newer poke arrived during the pull.
    const shouldStart = yield* Ref.modify(pokeStateRef, (current) => {
      const nextSha = input.sha ?? null;
      return [!current.running, { running: true, pendingSha: nextSha }] as const;
    });
    if (!shouldStart) return;

    const drainPokes = Effect.gen(function* () {
      while (true) {
        const nextSha = yield* Ref.modify(pokeStateRef, (current) => {
          if (current.pendingSha === undefined) {
            return [undefined, { running: false, pendingSha: undefined }] as const;
          }
          return [current.pendingSha, { running: true, pendingSha: undefined }] as const;
        });
        if (nextSha === undefined) return;
        yield* networkSemaphore.withPermits(1)(
          Effect.gen(function* () {
            const latest = yield* Ref.get(stateRef);
            if (nextSha && latest.remoteSha === nextSha) {
              yield* record({ stage: "settings-poke", result: "unchanged" });
              return;
            }
            yield* record({ stage: "settings-poke", result: "queued" });
            yield* syncNowNetwork();
          }),
        );
      }
    });

    yield* drainPokes.pipe(
      Effect.onError(() => Ref.set(pokeStateRef, { running: false, pendingSha: undefined })),
      Effect.ignoreCause({ log: true }),
      Effect.asVoid,
      Effect.forkIn(bgScope),
    );
  });

  const getSnapshot: FleetSettingsServiceShape["getSnapshot"] = Effect.fn(
    "FleetSettingsService.getSnapshot",
  )(function* () {
    return yield* buildSnapshot();
  });

  const syncNow: FleetSettingsServiceShape["syncNow"] = Effect.fn("FleetSettingsService.syncNow")(
    function* () {
      return yield* networkSemaphore.withPermits(1)(syncNowNetwork());
    },
  );

  const isKeyLocallyOverridden: FleetSettingsServiceShape["isKeyLocallyOverridden"] = Effect.fn(
    "FleetSettingsService.isKeyLocallyOverridden",
  )(function* (entryKey) {
    return (yield* Ref.get(stateRef)).localOverrides.includes(entryKey);
  });

  return FleetSettingsService.of({
    getSnapshot,
    syncNow,
    setOverride,
    reset,
    resolveJoin,
    handlePoke,
    isKeyLocallyOverridden,
    snapshotChanges: SubscriptionRef.changes(snapshotRef),
  });
});

export const layer = Layer.effect(FleetSettingsService, make());
