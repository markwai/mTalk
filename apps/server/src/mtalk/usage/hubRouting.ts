// @effect-diagnostics-next-line nodeBuiltinImport:off -- Reads non-secret excluded_models and writes ownership marker in ~/.mtalk/userdata/.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Path helpers for local state dir and ownership marker.
import * as NodePath from "node:path";

import {
  DEFAULT_HUB_ROUTING_POLICY,
  HubRoutingError,
  type HubRoutingAccountStatus,
  type HubRoutingPolicy,
  type HubRoutingProvider,
  type HubRoutingRunInput,
  type HubRoutingSaveInput,
  type HubRoutingSnapshot,
  type HubRoutingSourceReason,
  type HubRoutingSourceStatus,
  type ServerSettings,
  type UsageHubAccountState,
  type UsageLimitSourceAccount,
  type UsageLimitSourceConfig,
  type UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { isLocalLoopbackHost, normalizeHostname } from "@t3tools/shared/hostClassification";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  isNotFableExclusions,
  sameExclusions,
  planHubQuickUnkeep,
  planHubReleaseAllKeeps,
  planHubRouting,
  validateHubRoutingPattern,
  type HubRoutingCooldown,
  type HubRoutingInputAccount,
  type HubRoutingUnroutedEntry,
  type HubRoutingWeeklyWindow,
} from "@t3tools/shared/mtalk/hubRouting";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as ServerConfig from "../../config.ts";
import * as Settings from "../../serverSettings.ts";
import type { CliproxyHub, makeCliproxyApi } from "../../usage/cliproxyApi.ts";
import * as FleetProfileService from "../remote/FleetProfileService.ts";
import { extractWeeklyFromAuthFile } from "./hubAccountState.ts";
import { UsageListenerOwnership } from "./listenerOwnership.ts";

const TICK_INTERVAL_MS = 60_000;
const QUICK_INTERVAL_MS = 5 * 60_000;
const FULL_INTERVAL_MS = 30 * 60_000;
const FRESH_READING_MAX_AGE_MS = 5 * 60_000;
const MAX_AUTH_FILE_BYTES = 1024 * 1024;
const OWNERS_FILENAME = "hub-routing-owners.json";

type CliproxyApi = Effect.Success<typeof makeCliproxyApi>;
type AuthFile = Effect.Success<ReturnType<CliproxyApi["authFiles"]>>[number];

export interface HubRoutingOwnersFile {
  readonly version: 1;
  readonly updatedAt: string;
  readonly hubs: Readonly<
    Record<
      string,
      {
        readonly sourceId: string;
        readonly url: string;
        readonly paused: boolean;
        readonly exclusions?: readonly {
          readonly id: string;
          readonly models: readonly string[];
        }[];
        readonly updatedAt: string;
      }
    >
  >;
}

function defaultStateDir(): string {
  return NodePath.resolve(NodeOS.homedir(), ".mtalk", "userdata");
}

const EPOCH_ISO = "1970-01-01T00:00:00.000Z";

function hubApiErrorDetail(error: { readonly detail?: string; readonly message?: string }): string {
  return error.detail ?? error.message ?? "Could not reach CLIProxyAPI hub.";
}

function isDevIsolatedServer(config: Option.Option<ServerConfig.ServerConfig["Service"]>): boolean {
  if (process.env.MTALK_HUB_ROUTING_ALLOW_DEV === "1") return false;
  if (Option.isNone(config)) return true;
  if (config.value.devUrl !== undefined) return true;
  return NodePath.resolve(config.value.stateDir) !== defaultStateDir();
}

function hubEndpointOf(rawUrl: string): string | null {
  const parsed = URL.parse(rawUrl);
  if (!parsed || !/^https?:$/.test(parsed.protocol)) return null;
  return `${parsed.origin}${parsed.pathname.replace(/(\/management\.html)?\/*$/i, "")}`;
}

function normalizedLoopbackEndpoint(rawUrl: string): {
  readonly endpoint: string;
  readonly origin: string;
  readonly host: string;
  readonly port: number;
} | null {
  const parsed = URL.parse(rawUrl);
  if (!parsed || !/^https?:$/.test(parsed.protocol)) return null;
  if (!isLocalLoopbackHost(parsed.hostname)) return null;
  const host = normalizeHostname(parsed.hostname);
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const path = parsed.pathname.replace(/(\/management\.html)?\/*$/i, "");
  return {
    endpoint: `${parsed.protocol}//127.0.0.1:${port}${path}`,
    origin: parsed.origin,
    host,
    port,
  };
}

function hubSourceLabel(id: string, config: UsageLimitSourceConfig): string {
  if (config.label?.trim()) return config.label.trim();
  const parsed = URL.parse(config.url);
  return parsed?.host || id;
}

/**
 * Reads only the non-secret `excluded_models` string array from a local file-backed
 * CLIProxyAPI credential. Every other field (including tokens) is ignored and discarded.
 */
export function readLocalExcludedModels(
  filePath: string | undefined,
): readonly string[] | undefined {
  if (!filePath || !filePath.trim()) return undefined;
  try {
    const stat = NodeFS.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_AUTH_FILE_BYTES) return undefined;
    const raw = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const field = Object.hasOwn(raw, "excluded_models")
      ? raw["excluded_models"]
      : raw["excluded-models"];
    if (field === undefined || field === null) return [];
    if (!Array.isArray(field)) return undefined;
    if (!field.every((item): item is string => typeof item === "string")) return undefined;
    return field;
  } catch {
    return undefined;
  }
}

function parseCooldowns(raw: unknown): readonly HubRoutingCooldown[] {
  if (!Array.isArray(raw)) return [];
  const results: HubRoutingCooldown[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const modelRaw = record.model_key ?? record.model;
    const retryRaw =
      record.retry_at ??
      record.next_retry_at ??
      record.until ??
      record.ends_at ??
      record.expires_at;
    const retryAtMs = typeof retryRaw === "string" ? Date.parse(retryRaw) : NaN;
    results.push({
      ...(typeof modelRaw === "string" ? { model: modelRaw } : {}),
      ...(Number.isFinite(retryAtMs) ? { retryAtMs } : {}),
    });
  }
  return results;
}

function numericField(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function isConfigurableRoutableAccount(account: AuthFile): account is AuthFile & {
  readonly provider: HubRoutingProvider;
} {
  return (
    !account.runtime_only &&
    account.source === "file" &&
    !account.oauth_provider &&
    !account.disabled &&
    (account.provider === "claude" || account.provider === "codex")
  );
}

function isGeneralWeeklyWindow(window: { readonly id: string; readonly kind: string }): boolean {
  return (
    window.kind === "weekly" &&
    !window.id.startsWith("seven_day_") &&
    !window.id.startsWith("model:")
  );
}

function isFableWeeklyWindow(window: {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
}): boolean {
  return (
    window.kind === "weekly" &&
    (window.id.toLowerCase() === "seven_day_fable" ||
      window.id.toLowerCase() === "model:fable" ||
      window.label.toLowerCase().includes("fable"))
  );
}

function extractLiveWeeklyAndFable(reading: UsageLimitSourceAccount | undefined): {
  readonly weekly: HubRoutingWeeklyWindow | null;
  readonly fableUsedFraction: number | null;
} {
  if (!reading || reading.usageLimits.unavailable) {
    return { weekly: null, fableUsedFraction: null };
  }
  const windows = reading.usageLimits.windows;
  const generalWeekly = windows.find(isGeneralWeeklyWindow);
  const resetMs = generalWeekly?.resetsAt ? Date.parse(generalWeekly.resetsAt) : NaN;
  const weekly =
    generalWeekly && Number.isFinite(resetMs)
      ? { resetMs, usedFraction: generalWeekly.usedPercent / 100 }
      : null;

  const fableWindow = windows.find(isFableWeeklyWindow);
  const fableUsedFraction = fableWindow ? fableWindow.usedPercent / 100 : null;
  return { weekly, fableUsedFraction };
}

function readingMatchesAccount(
  reading: UsageLimitSourceAccount | undefined,
  file: AuthFile,
): reading is UsageLimitSourceAccount {
  if (!reading) return false;
  const expectedDriver = file.provider === "claude" ? "claudeAgent" : "codex";
  if (reading.driver !== expectedDriver) return false;
  const fileEmail = file.email?.trim().toLowerCase();
  const readingEmail = reading.email?.trim().toLowerCase();
  if (fileEmail !== readingEmail) return false;
  const fileWorkspace = file.id_token?.chatgpt_account_id?.trim() || undefined;
  const readingWorkspace = reading.workspaceId?.trim() || undefined;
  return fileWorkspace === readingWorkspace;
}

function accountReadingNeedsRefresh(
  reading: UsageLimitSourceAccount | undefined,
  file: AuthFile,
  nowMs: number,
): boolean {
  if (!readingMatchesAccount(reading, file) || reading.usageLimits.unavailable) return true;
  const checkedAtMs = Date.parse(reading.usageLimits.checkedAt);
  if (!Number.isFinite(checkedAtMs) || nowMs - checkedAtMs >= FRESH_READING_MAX_AGE_MS) {
    return true;
  }
  const generalWeekly = reading.usageLimits.windows.find(isGeneralWeeklyWindow);
  if (generalWeekly?.resetsAt) {
    const resetMs = Date.parse(generalWeekly.resetsAt);
    if (Number.isFinite(resetMs) && resetMs <= nowMs) return true;
  }
  return false;
}

function readOwnersFile(filePath: string): HubRoutingOwnersFile {
  try {
    if (!NodeFS.existsSync(filePath)) {
      return { version: 1, updatedAt: EPOCH_ISO, hubs: {} };
    }
    const raw = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as Partial<HubRoutingOwnersFile>;
    if (raw.version === 1 && raw.hubs && typeof raw.hubs === "object" && !Array.isArray(raw.hubs)) {
      return {
        version: 1,
        updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : EPOCH_ISO,
        hubs: raw.hubs,
      };
    }
  } catch {
    // Recreate cleanly on next successful write.
  }
  return { version: 1, updatedAt: EPOCH_ISO, hubs: {} };
}

function stageOwnersFile(filePath: string, data: HubRoutingOwnersFile, flush = false) {
  try {
    if (NodeFS.existsSync(filePath) && !NodeFS.statSync(filePath).isFile()) return;
    NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    NodeFS.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flush });
    return (publish: boolean) => {
      try {
        if (publish) NodeFS.renameSync(tmp, filePath);
        else NodeFS.rmSync(tmp, { force: true });
        return true;
      } catch {
        return false;
      }
    };
  } catch {
    return;
  }
}

function writeOwnersFile(filePath: string, data: HubRoutingOwnersFile) {
  stageOwnersFile(filePath, data)?.(true);
}

function ownedRecords(
  previous: HubRoutingOwnersFile["hubs"][string] | undefined,
  sourceId: string,
  url: string,
) {
  if (previous?.sourceId !== sourceId || !Array.isArray(previous.exclusions)) return;
  const target = normalizedLoopbackEndpoint(url);
  return target && normalizedLoopbackEndpoint(previous.url)?.endpoint === target.endpoint
    ? previous.exclusions
    : undefined;
}

function settingsRoutingSignature(settings: ServerSettings | null): string {
  if (!settings) return "";
  return JSON.stringify({
    paused: settings.mtalkHubRoutingPaused,
    local: settings.mtalkHubRoutingLocalPolicy?.savedAt ?? null,
    sources: Object.entries(settings.usageLimitSources)
      .filter(([, value]) => value.kind === "cliproxy")
      .map(([id, value]) => [id, value.enabled, value.url, value.managementKeyFile]),
  });
}

export interface MakeHubRoutingOptions {
  readonly api: CliproxyApi;
  readonly lock: Semaphore.Semaphore;
  readonly readManagementKey: (config: UsageLimitSourceConfig) => Effect.Effect<string>;
  readonly getSnapshots: Effect.Effect<ReadonlyArray<UsageLimitSourceSnapshot>>;
  readonly publishSourceSnapshot: (
    id: UsageLimitSourceId,
    config: UsageLimitSourceConfig,
    read: Effect.Success<ReturnType<CliproxyApi["readAccounts"]>>,
    readStartedAtIso: string,
  ) => Effect.Effect<void>;
  readonly patchLocalStates: (
    id: UsageLimitSourceId,
    updates: ReadonlyMap<
      string,
      { readonly priority?: number | undefined; readonly keptForFable?: boolean | undefined }
    >,
  ) => Effect.Effect<void>;
  readonly allowInDev?: boolean | undefined;
  readonly startBackgroundLoops?: boolean | undefined;
  readonly ownersFilePath?: string | undefined;
}

export const makeHubRouting = Effect.fn("HubRouting.make")(function* (
  options: MakeHubRoutingOptions,
) {
  const settingsService = yield* Settings.ServerSettingsService;
  const ownership = yield* UsageListenerOwnership;
  const currentUid = yield* HostProcess.UserId;
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fleetProfile = yield* Effect.serviceOption(FleetProfileService.FleetProfileService);
  const hostPowerMonitor = yield* Effect.serviceOption(HostPowerMonitor.HostPowerMonitor);

  const stateDir = Option.isSome(serverConfig) ? serverConfig.value.stateDir : undefined;
  const devServerBlocked = options.allowInDev === true ? false : isDevIsolatedServer(serverConfig);
  const ownersPath: string | undefined =
    options.ownersFilePath ?? (stateDir ? NodePath.join(stateDir, OWNERS_FILENAME) : undefined);

  const passLock = yield* Semaphore.make(1);
  const hubStatusesRef = yield* Ref.make<ReadonlyMap<UsageLimitSourceId, HubRoutingSourceStatus>>(
    new Map(),
  );
  const keptMapRef = yield* Ref.make<ReadonlyMap<string, ReadonlySet<string>>>(new Map());
  const managedSources = new Map<
    UsageLimitSourceId,
    { readonly config: UsageLimitSourceConfig; readonly port: number; readonly host: string }
  >();
  const pendingCleanups = new Map<
    number,
    {
      readonly sourceId: UsageLimitSourceId;
      readonly config: UsageLimitSourceConfig;
      readonly port: number;
      readonly host: string;
    }
  >();

  function isClaimedByMtalk(sourceId: UsageLimitSourceId, port: number): boolean {
    const managed = managedSources.get(sourceId);
    if (managed && managed.port === port) return true;
    if (!ownersPath) return false;
    const entry = readOwnersFile(ownersPath).hubs[String(port)];
    return entry !== undefined && entry.sourceId === sourceId;
  }

  let lastFullAtMs = Number.NEGATIVE_INFINITY;
  let lastQuickAtMs = Number.NEGATIVE_INFINITY;
  let lastSyncedFleetSavedAt: string | null = null;
  let prevSettingsSig: string | null = null;

  const resolvePolicyState = Effect.fn("HubRouting.resolvePolicyState")(function* () {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.orElseSucceed((): ServerSettings | null => null),
    );
    const paused = settings?.mtalkHubRoutingPaused === true;
    const localPolicy = settings?.mtalkHubRoutingLocalPolicy ?? null;
    const fleetReport = Option.isSome(fleetProfile)
      ? yield* fleetProfile.value.hubRoutingState.pipe(
          Effect.orElseSucceed(() => ({
            policy: null as HubRoutingPolicy | null,
            fleetConnected: false,
            writable: false,
          })),
        )
      : { policy: null as HubRoutingPolicy | null, fleetConnected: false, writable: false };

    if (fleetReport.fleetConnected) {
      if (fleetReport.policy) {
        return {
          settings,
          paused,
          fleetConnected: true,
          writable: fleetReport.writable,
          source: "fleet" as const,
          policy: fleetReport.policy,
        };
      }
      return {
        settings,
        paused,
        fleetConnected: true,
        writable: fleetReport.writable,
        source: (localPolicy ? "local" : "default") as "local" | "default",
        policy: localPolicy ?? DEFAULT_HUB_ROUTING_POLICY,
      };
    }
    return {
      settings,
      paused,
      fleetConnected: false,
      writable: true,
      source: (localPolicy ? "local" : "default") as "local" | "default",
      policy: localPolicy ?? DEFAULT_HUB_ROUTING_POLICY,
    };
  });

  const updateOwnerMarker = (
    port: number,
    entry: { readonly sourceId: string; readonly url: string; readonly paused: boolean } | null,
    nowIso: string,
  ) => {
    if (devServerBlocked || !ownersPath) return;
    const current = readOwnersFile(ownersPath);
    const hubs = { ...current.hubs };
    const key = String(port);
    if (entry === null) {
      delete hubs[key];
    } else {
      const retained = ownedRecords(hubs[key], entry.sourceId, entry.url);
      hubs[key] = { ...entry, updatedAt: nowIso, ...(retained ? { exclusions: retained } : {}) };
    }
    writeOwnersFile(ownersPath, { version: 1, updatedAt: nowIso, hubs });
  };

  // Never claim an arbitrary custom list merely because it matches a new rule.
  const exclusionOwner = (sourceId: UsageLimitSourceId, url: string) => {
    const port = normalizedLoopbackEndpoint(url)?.port;
    const records =
      ownersPath && port
        ? ownedRecords(readOwnersFile(ownersPath).hubs[String(port)], sourceId, url)
        : undefined;
    return {
      owns: (id: string, models: readonly string[] | undefined) =>
        records?.some((entry) => entry?.id === id && sameExclusions(models, entry.models)) ?? false,
      stage: (id: string, models: readonly string[] | null, now: string) => {
        if (!port || !ownersPath || devServerBlocked) return;
        const current = readOwnersFile(ownersPath);
        const old = current.hubs[String(port)];
        const previous = ownedRecords(old, sourceId, url) ?? [];
        const next = previous.filter((entry) => entry?.id !== id);
        if (models) next.push({ id, models });
        else if (next.length === previous.length) return;
        return stageOwnersFile(
          ownersPath,
          {
            version: 1,
            updatedAt: now,
            hubs: {
              ...current.hubs,
              [String(port)]: {
                sourceId,
                url,
                paused: old?.paused ?? false,
                updatedAt: now,
                exclusions: next,
              },
            },
          },
          models !== null,
        );
      },
    };
  };

  const pruneRemovedOwnerMarkers = (keepPorts: ReadonlySet<string>, nowIso: string) => {
    if (devServerBlocked || !ownersPath) return;
    const current = readOwnersFile(ownersPath);
    let dirty = false;
    const hubs: Record<string, HubRoutingOwnersFile["hubs"][string]> = {};
    for (const [port, entry] of Object.entries(current.hubs)) {
      if (keepPorts.has(port)) {
        hubs[port] = entry;
      } else {
        dirty = true;
      }
    }
    if (dirty) {
      writeOwnersFile(ownersPath, { version: 1, updatedAt: nowIso, hubs });
    }
  };

  const isOwnedLoopbackPort = Effect.fn("HubRouting.isOwnedLoopbackPort")(function* (
    port: number,
    host: string,
  ) {
    const includeIpv6 = host === "localhost" || host === "::1";
    const owners = yield* ownership.owners(port, { includeIpv6 });
    return (
      currentUid !== undefined &&
      owners !== undefined &&
      owners.length > 0 &&
      owners.every((owner) => owner === currentUid)
    );
  });

  const setKeptForSource = (sourceId: UsageLimitSourceId, ids: ReadonlySet<string>) =>
    Ref.update(keptMapRef, (prev) => {
      const next = new Map(prev);
      if (ids.size === 0) next.delete(sourceId);
      else next.set(sourceId, ids);
      return next;
    });

  const clearKeptInStatuses = (sourceId: UsageLimitSourceId, releasedIds: ReadonlySet<string>) =>
    Ref.update(hubStatusesRef, (prev) => {
      const existing = prev.get(sourceId);
      if (!existing || releasedIds.size === 0) return prev;
      const next = new Map(prev);
      next.set(sourceId, {
        ...existing,
        accounts: existing.accounts.map((account) =>
          releasedIds.has(account.id) ? { ...account, keptForFable: false } : account,
        ),
      });
      return next;
    });

  const classifySources = Effect.fn("HubRouting.classifySources")(function* (
    sources: ServerSettings["usageLimitSources"],
    policyEnabled: boolean,
    paused: boolean,
  ) {
    const seenEndpoints = new Set<string>();
    const results: Array<{
      readonly sourceId: UsageLimitSourceId;
      readonly config: UsageLimitSourceConfig;
      readonly label: string;
      readonly eligible: boolean;
      readonly reason?: HubRoutingSourceReason | undefined;
      readonly loopback?: ReturnType<typeof normalizedLoopbackEndpoint>;
    }> = [];

    for (const [rawId, config] of Object.entries(sources)) {
      if (config.kind !== "cliproxy") continue;
      const sourceId = rawId as UsageLimitSourceId;
      const label = hubSourceLabel(rawId, config);
      const loopback = normalizedLoopbackEndpoint(config.url);
      if (!config.enabled) {
        results.push({ sourceId, config, label, eligible: false, reason: "disabled", loopback });
        continue;
      }
      if (!loopback) {
        results.push({ sourceId, config, label, eligible: false, reason: "remote" });
        continue;
      }
      if (seenEndpoints.has(loopback.endpoint)) {
        results.push({ sourceId, config, label, eligible: false, reason: "duplicate", loopback });
        continue;
      }
      seenEndpoints.add(loopback.endpoint);
      if (devServerBlocked) {
        results.push({ sourceId, config, label, eligible: false, reason: "dev-server", loopback });
        continue;
      }
      const ownedByUser = yield* isOwnedLoopbackPort(loopback.port, loopback.host);
      if (!ownedByUser) {
        results.push({
          sourceId,
          config,
          label,
          eligible: false,
          reason: "ownership-unverified",
          loopback,
        });
        continue;
      }
      if (!policyEnabled) {
        results.push({
          sourceId,
          config,
          label,
          eligible: false,
          reason: "policy-disabled",
          loopback,
        });
        continue;
      }
      if (paused) {
        results.push({ sourceId, config, label, eligible: false, reason: "paused", loopback });
        continue;
      }
      results.push({ sourceId, config, label, eligible: true, loopback });
    }
    return results;
  });

  const releaseKeepsOnHub = Effect.fn("HubRouting.releaseKeepsOnHub")(function* (
    sourceId: UsageLimitSourceId,
    config: UsageLimitSourceConfig,
    releaseOptions?: { readonly skipLocalState?: boolean | undefined },
  ): Effect.fn.Return<{
    readonly ok: boolean;
    readonly error?: string | undefined;
    readonly releasedIds: ReadonlySet<string>;
  }> {
    const managementKey = yield* options.readManagementKey(config);
    if (!managementKey) {
      return { ok: false, error: "No management key configured.", releasedIds: new Set() };
    }
    const hub: CliproxyHub = { url: config.url, managementKey };
    const filesResult = yield* options.api.authFiles(hub).pipe(Effect.result);
    if (filesResult._tag === "Failure") {
      return {
        ok: false,
        error: hubApiErrorDetail(filesResult.failure),
        releasedIds: new Set(),
      };
    }
    const owner = exclusionOwner(sourceId, config.url);
    const claudeAccounts: HubRoutingInputAccount[] = filesResult.success
      .filter(
        (file): file is AuthFile & { readonly provider: "claude" } =>
          isConfigurableRoutableAccount(file) && file.provider === "claude",
      )
      .map((file) => ({
        id: file.id,
        name: file.name ?? file.id,
        provider: "claude",
        email: file.email,
        currentPriority: numericField(file.priority),
        disabled: file.disabled ?? false,
        unavailable: file.unavailable === true,
        cooldowns: parseCooldowns(file.cooldowns),
        weekly: null,
        excludedModels: readLocalExcludedModels(file.path),
      }));
    const toRelease = planHubReleaseAllKeeps(
      claudeAccounts.map((account) => ({
        ...account,
        ownedExclusions: owner.owns(account.id, account.excludedModels),
      })),
    );
    if (toRelease.length === 0) {
      if (!releaseOptions?.skipLocalState) {
        yield* setKeptForSource(sourceId, new Set());
      }
      return { ok: true, releasedIds: new Set() };
    }

    const releasedIds = new Set<string>();
    const remainingKept = new Set<string>();
    let releaseError: string | undefined;

    yield* options.lock.withPermits(1)(
      Effect.gen(function* () {
        for (const entry of toRelease) {
          const res = yield* options.api
            .setAccountFields(hub, entry.name, { excluded_models: null })
            .pipe(Effect.result);
          if (res._tag === "Success") {
            releasedIds.add(entry.id);
            owner.stage(entry.id, null, DateTime.formatIso(yield* DateTime.now))?.(true);
          } else {
            remainingKept.add(entry.id);
            releaseError = res.failure.detail;
          }
        }
        if (!releaseOptions?.skipLocalState) {
          yield* setKeptForSource(sourceId, remainingKept);
          if (releasedIds.size > 0) {
            const patch = new Map(
              [...releasedIds].map((id) => [id, { keptForFable: false }] as const),
            );
            yield* options
              .patchLocalStates(sourceId, patch)
              .pipe(Effect.ignoreCause({ log: true }));
          }
        }
      }),
    );

    if (!releaseOptions?.skipLocalState) {
      yield* clearKeptInStatuses(sourceId, releasedIds);
      if (releasedIds.size > 0) {
        const rereadStartedAtIso = DateTime.formatIso(yield* DateTime.now);
        const reread = yield* options.api.readAccounts(hub).pipe(Effect.result);
        if (reread._tag === "Success") {
          yield* options
            .publishSourceSnapshot(sourceId, config, reread.success, rereadStartedAtIso)
            .pipe(Effect.ignoreCause({ log: true }));
        }
      }
    }
    return {
      ok: releaseError === undefined,
      ...(releaseError ? { error: releaseError } : {}),
      releasedIds,
    };
  });

  const routeSingleHub = Effect.fn("HubRouting.routeSingleHub")(function* (input: {
    readonly sourceId: UsageLimitSourceId;
    readonly config: UsageLimitSourceConfig;
    readonly label: string;
    readonly port: number;
    readonly host: string;
    readonly policy: HubRoutingPolicy;
    readonly nowMs: number;
    readonly nowIso: string;
    readonly previousStatus: HubRoutingSourceStatus | undefined;
  }): Effect.fn.Return<HubRoutingSourceStatus> {
    const managementKey = yield* options.readManagementKey(input.config);
    if (!managementKey) {
      return {
        sourceId: input.sourceId,
        label: input.label,
        url: input.config.url,
        eligible: true,
        lastError: "No management key configured.",
        ...(input.previousStatus?.appliedPolicySavedAt
          ? { appliedPolicySavedAt: input.previousStatus.appliedPolicySavedAt }
          : {}),
        warnings: [],
        accounts: input.previousStatus?.accounts ?? [],
      };
    }
    const hub: CliproxyHub = { url: input.config.url, managementKey };
    const filesResult = yield* options.api.authFiles(hub).pipe(Effect.result);
    if (filesResult._tag === "Failure") {
      return {
        sourceId: input.sourceId,
        label: input.label,
        url: input.config.url,
        eligible: true,
        lastError: hubApiErrorDetail(filesResult.failure),
        ...(input.previousStatus?.appliedPolicySavedAt
          ? { appliedPolicySavedAt: input.previousStatus.appliedPolicySavedAt }
          : {}),
        warnings: [],
        accounts: input.previousStatus?.accounts ?? [],
      };
    }
    const files = filesResult.success;
    const configurable = files.filter(isConfigurableRoutableAccount);
    const unrouted: HubRoutingUnroutedEntry[] = files
      .filter(
        (file) =>
          !file.disabled &&
          !isConfigurableRoutableAccount(file) &&
          (file.provider === "claude" || file.provider === "codex"),
      )
      .map((file) => ({
        id: file.id,
        provider: file.provider as HubRoutingProvider,
        priority: numericField(file.priority),
        label: file.email ?? file.name ?? file.id,
      }));

    // Reuse cached snapshot readings only when endpoint & account identity match and checkedAt is fresh.
    const expectedEndpoint = hubEndpointOf(input.config.url);
    const snapshots = yield* options.getSnapshots;
    const currentSnapshot = snapshots.find(
      (snapshot) =>
        snapshot.id === input.sourceId &&
        expectedEndpoint !== null &&
        snapshot.endpoint === expectedEndpoint,
    );
    const snapshotAccounts = new Map(
      (currentSnapshot?.accounts ?? []).map((account) => [account.id, account]),
    );
    const needsLiveRead = configurable.some((file) =>
      accountReadingNeedsRefresh(snapshotAccounts.get(file.id), file, input.nowMs),
    );

    let liveAccounts = snapshotAccounts;
    if (needsLiveRead && configurable.length > 0) {
      const readStartedAtIso = DateTime.formatIso(yield* DateTime.now);
      const readResult = yield* options.api.readAccounts(hub).pipe(Effect.result);
      if (readResult._tag === "Success") {
        liveAccounts = new Map(readResult.success.accounts.map((account) => [account.id, account]));
        yield* options
          .publishSourceSnapshot(input.sourceId, input.config, readResult.success, readStartedAtIso)
          .pipe(Effect.ignoreCause({ log: true }));
      }
    }

    const initialExcluded = new Map<string, readonly string[] | undefined>();
    const initialPriority = new Map<string, number>();
    const owner = exclusionOwner(input.sourceId, input.config.url);
    const plannerInputs: HubRoutingInputAccount[] = configurable.map((file) => {
      const rawReading = liveAccounts.get(file.id);
      const reading = readingMatchesAccount(rawReading, file) ? rawReading : undefined;
      const { weekly: liveWeekly, fableUsedFraction } = extractLiveWeeklyAndFable(reading);
      const fallbackWeekly = liveWeekly ?? extractWeeklyFromAuthFile(file);
      const workspaceId = file.id_token?.chatgpt_account_id?.trim() || undefined;
      const excluded = file.provider === "claude" ? readLocalExcludedModels(file.path) : undefined;
      const priority = numericField(file.priority);
      initialExcluded.set(file.id, excluded);
      initialPriority.set(file.id, priority);
      return {
        id: file.id,
        name: file.name ?? file.id,
        provider: file.provider,
        email: file.email,
        workspaceId,
        tag: workspaceId?.slice(0, 8),
        currentPriority: priority,
        disabled: file.disabled ?? false,
        unavailable: file.unavailable === true,
        cooldowns: parseCooldowns(file.cooldowns),
        weekly: fallbackWeekly,
        fableUsedFraction,
        excludedModels: excluded,
        ownedExclusions: owner.owns(file.id, excluded),
      };
    });

    const plan = planHubRouting({
      accounts: plannerInputs,
      unrouted,
      policy: input.policy,
      nowMs: input.nowMs,
    });

    const confirmedPriority = new Map<string, number>(initialPriority);
    const confirmedKept = new Map<string, boolean>(
      configurable.map((file) => [
        file.id,
        file.provider === "claude" &&
          (isNotFableExclusions(initialExcluded.get(file.id)) ||
            owner.owns(file.id, initialExcluded.get(file.id))),
      ]),
    );

    let writeError: string | undefined;
    let exclusionsMutated = false;
    let abortedBecauseChanged = false;

    yield* options.lock.withPermits(1)(
      Effect.gen(function* () {
        // Revalidate settings inside refreshLock before writing so a source removed/disabled/moved during live reads is never mutated.
        const freshSettings = yield* settingsService.getSettings.pipe(
          Effect.orElseSucceed((): ServerSettings | null => null),
        );
        const freshConfig = freshSettings?.usageLimitSources[input.sourceId];
        if (
          !freshSettings ||
          freshSettings.mtalkHubRoutingPaused ||
          !freshConfig ||
          !freshConfig.enabled ||
          freshConfig.kind !== "cliproxy" ||
          freshConfig.managementKeyFile !== input.config.managementKeyFile ||
          hubEndpointOf(freshConfig.url) !== expectedEndpoint
        ) {
          abortedBecauseChanged = true;
          return;
        }

        const localPatch = new Map<
          string,
          { readonly priority?: number | undefined; readonly keptForFable?: boolean | undefined }
        >();

        for (const write of plan.writes) {
          // Flush the new marker before PATCH, but publish it only after the hub acknowledges it.
          const custom = write.excludedModels && !isNotFableExclusions(write.excludedModels);
          const finish =
            write.excludedModels !== undefined
              ? owner.stage(write.id, custom ? write.excludedModels : null, input.nowIso)
              : undefined;
          if (custom && !finish) {
            writeError =
              "Cannot save ownership for custom exclusions. Check the local state directory.";
            continue;
          }
          const patch = options.api
            .setAccountFields(hub, write.name, {
              ...(write.priority !== undefined ? { priority: write.priority } : {}),
              ...(write.excludedModels !== undefined
                ? { excluded_models: write.excludedModels }
                : {}),
            })
            .pipe(Effect.result);
          const res = yield* finish
            ? patch.pipe(
                Effect.tap((result) =>
                  Effect.sync(() => {
                    if (!finish(result._tag === "Success") && result._tag === "Success")
                      writeError =
                        "Exclusions changed but ownership could not be saved. Check this account on the hub.";
                  }),
                ),
                Effect.uninterruptible,
              )
            : patch;
          if (res._tag === "Success") {
            const nextPriority = write.priority ?? confirmedPriority.get(write.id);
            const nextKept =
              write.excludedModels !== undefined
                ? write.excludedModels !== null
                : confirmedKept.get(write.id);
            if (write.priority !== undefined) confirmedPriority.set(write.id, write.priority);
            if (write.excludedModels !== undefined) {
              exclusionsMutated = true;
              confirmedKept.set(write.id, write.excludedModels !== null);
            }
            localPatch.set(write.id, {
              ...(nextPriority !== undefined ? { priority: nextPriority } : {}),
              ...(write.provider === "claude" ? { keptForFable: nextKept === true } : {}),
            });
          } else {
            writeError = res.failure.detail;
          }
        }

        const prevKept = (yield* Ref.get(keptMapRef)).get(input.sourceId);
        // Ensure startup/zero-write passes annotate newly discovered keeps and clear stale/disabled keeps without no-op broadcasts.
        for (const [id, isKept] of confirmedKept) {
          const wasKept = prevKept?.has(id) ?? false;
          if (isKept && !wasKept && !localPatch.has(id)) {
            localPatch.set(id, { keptForFable: true });
          } else if (!isKept && wasKept && !localPatch.has(id)) {
            localPatch.set(id, { keptForFable: false });
          }
        }
        if (prevKept) {
          for (const id of prevKept) {
            if (!confirmedKept.get(id) && !localPatch.has(id)) {
              localPatch.set(id, { keptForFable: false });
            }
          }
        }

        const keptIds = new Set(
          [...confirmedKept.entries()].filter(([, isKept]) => isKept).map(([id]) => id),
        );
        yield* setKeptForSource(input.sourceId, keptIds);

        if (localPatch.size > 0) {
          yield* options
            .patchLocalStates(input.sourceId, localPatch)
            .pipe(Effect.ignoreCause({ log: true }));
        }
      }),
    );

    if (exclusionsMutated && !abortedBecauseChanged) {
      // Refresh model lists outside refreshLock so pooled usage & auto-resume stay accurate after keep/unkeep.
      const rereadStartedAtIso = DateTime.formatIso(yield* DateTime.now);
      const reread = yield* options.api.readAccounts(hub).pipe(Effect.result);
      if (reread._tag === "Success") {
        yield* options
          .publishSourceSnapshot(input.sourceId, input.config, reread.success, rereadStartedAtIso)
          .pipe(Effect.ignoreCause({ log: true }));
      }
    }

    if (abortedBecauseChanged) {
      return {
        sourceId: input.sourceId,
        label: input.label,
        url: input.config.url,
        eligible: false,
        reason: "disabled",
        warnings: [],
        accounts: [],
      };
    }

    managedSources.set(input.sourceId, {
      config: input.config,
      port: input.port,
      host: input.host,
    });

    if (!writeError) {
      updateOwnerMarker(
        input.port,
        { sourceId: input.sourceId, url: input.config.url, paused: false },
        input.nowIso,
      );
    }

    const actualAccounts: HubRoutingAccountStatus[] = plan.accounts.map((entry) => ({
      ...entry,
      priority: confirmedPriority.get(entry.id) ?? entry.priority,
      keptForFable: entry.provider === "claude" ? (confirmedKept.get(entry.id) ?? false) : false,
    }));

    const appliedPolicySavedAt = writeError
      ? input.previousStatus?.appliedPolicySavedAt
      : input.policy.savedAt;

    return {
      sourceId: input.sourceId,
      label: input.label,
      url: input.config.url,
      eligible: true,
      lastRunAt: input.nowIso,
      ...(appliedPolicySavedAt ? { appliedPolicySavedAt } : {}),
      ...(writeError ? { lastError: writeError } : {}),
      warnings: [...plan.warnings],
      accounts: actualAccounts,
    };
  });

  const runFullPass = Effect.fn("HubRouting.runFullPass")(function* (
    targetSourceId?: UsageLimitSourceId,
  ) {
    return yield* passLock.withPermits(1)(
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const nowIso = DateTime.formatIso(now);
        const resolved = yield* resolvePolicyState();
        prevSettingsSig = settingsRoutingSignature(resolved.settings);
        const sources = resolved.settings?.usageLimitSources ?? {};
        const classified = yield* classifySources(
          sources,
          resolved.policy.enabled,
          resolved.paused,
        );

        const nextStatuses = new Map(yield* Ref.get(hubStatusesRef));
        const keepOwnerPorts = new Set<string>();
        const activeSourceIds = new Set<UsageLimitSourceId>();
        const activeLoopbackPorts = new Set<number>(
          classified
            .filter(
              (item) => item.eligible && item.loopback !== null && item.loopback !== undefined,
            )
            .map((item) => item.loopback!.port),
        );

        // If a previously managed source was repointed to a different port or remote URL, queue the old port for cleanup.
        for (const item of classified) {
          const prevManaged = managedSources.get(item.sourceId);
          if (prevManaged && prevManaged.port !== item.loopback?.port) {
            if (!activeLoopbackPorts.has(prevManaged.port)) {
              pendingCleanups.set(prevManaged.port, {
                sourceId: item.sourceId,
                ...prevManaged,
              });
            }
            managedSources.delete(item.sourceId);
          }
        }

        for (const item of classified) {
          activeSourceIds.add(item.sourceId);
          if (targetSourceId && item.sourceId !== targetSourceId) {
            if (
              item.loopback &&
              (item.eligible ||
                (isClaimedByMtalk(item.sourceId, item.loopback.port) &&
                  (item.reason === "paused" ||
                    item.reason === "policy-disabled" ||
                    item.reason === "ownership-unverified")))
            ) {
              keepOwnerPorts.add(String(item.loopback.port));
            }
            continue;
          }
          if (!item.eligible) {
            let cleanupError: string | undefined;
            if (item.reason === "paused" && item.loopback) {
              if (
                !activeLoopbackPorts.has(item.loopback.port) &&
                isClaimedByMtalk(item.sourceId, item.loopback.port)
              ) {
                const cleanup = yield* releaseKeepsOnHub(item.sourceId, item.config);
                keepOwnerPorts.add(String(item.loopback.port));
                if (cleanup.ok) {
                  updateOwnerMarker(
                    item.loopback.port,
                    { sourceId: item.sourceId, url: item.config.url, paused: true },
                    nowIso,
                  );
                  managedSources.delete(item.sourceId);
                } else {
                  cleanupError = cleanup.error;
                }
              }
            } else if (item.reason === "policy-disabled" && item.loopback) {
              // Never touch hubs mTalk never claimed (e.g. default policy before opt-in); on previously claimed hubs, release keeps and keep claim paused so legacy script stays retired.
              if (
                !activeLoopbackPorts.has(item.loopback.port) &&
                isClaimedByMtalk(item.sourceId, item.loopback.port)
              ) {
                const cleanup = yield* releaseKeepsOnHub(item.sourceId, item.config);
                keepOwnerPorts.add(String(item.loopback.port));
                if (cleanup.ok) {
                  updateOwnerMarker(
                    item.loopback.port,
                    { sourceId: item.sourceId, url: item.config.url, paused: true },
                    nowIso,
                  );
                  managedSources.delete(item.sourceId);
                } else {
                  cleanupError = cleanup.error;
                }
              }
            } else if (item.reason === "disabled") {
              const prevManaged = managedSources.get(item.sourceId);
              const candidateLoopback = prevManaged
                ? { port: prevManaged.port, host: prevManaged.host }
                : item.loopback;
              if (candidateLoopback && activeLoopbackPorts.has(candidateLoopback.port)) {
                // Another active source routes this same loopback port; never strip its keeps.
                managedSources.delete(item.sourceId);
                yield* setKeptForSource(item.sourceId, new Set());
              } else if (
                !devServerBlocked &&
                candidateLoopback &&
                isClaimedByMtalk(item.sourceId, candidateLoopback.port)
              ) {
                const owned = yield* isOwnedLoopbackPort(
                  candidateLoopback.port,
                  candidateLoopback.host,
                );
                if (owned) {
                  const cleanup = yield* releaseKeepsOnHub(
                    item.sourceId,
                    prevManaged?.config ?? item.config,
                  );
                  if (cleanup.ok) {
                    managedSources.delete(item.sourceId);
                    yield* setKeptForSource(item.sourceId, new Set());
                  } else {
                    keepOwnerPorts.add(String(candidateLoopback.port));
                    cleanupError = cleanup.error;
                  }
                } else {
                  keepOwnerPorts.add(String(candidateLoopback.port));
                }
              }
            } else if (item.reason === "ownership-unverified" && item.loopback) {
              // Keep existing marker during transient hub restarts / lsof hiccups so legacy script doesn't race.
              if (isClaimedByMtalk(item.sourceId, item.loopback.port)) {
                keepOwnerPorts.add(String(item.loopback.port));
              }
            }
            nextStatuses.set(item.sourceId, {
              sourceId: item.sourceId,
              label: item.label,
              url: item.config.url,
              eligible: false,
              ...(item.reason ? { reason: item.reason } : {}),
              ...(cleanupError ? { lastError: cleanupError } : {}),
              warnings: [],
              accounts: [],
            });
            continue;
          }
          pendingCleanups.delete(item.loopback!.port);
          keepOwnerPorts.add(String(item.loopback!.port));
          const status = yield* routeSingleHub({
            sourceId: item.sourceId,
            config: item.config,
            label: item.label,
            port: item.loopback!.port,
            host: item.loopback!.host,
            policy: resolved.policy,
            nowMs,
            nowIso,
            previousStatus: nextStatuses.get(item.sourceId),
          });
          nextStatuses.set(item.sourceId, status);
        }

        if (!targetSourceId) {
          // Move any previously managed hub source removed from settings into pendingCleanups until release succeeds.
          for (const [removedId, prev] of managedSources) {
            if (activeSourceIds.has(removedId)) continue;
            if (!activeLoopbackPorts.has(prev.port)) {
              pendingCleanups.set(prev.port, { sourceId: removedId, ...prev });
            } else {
              yield* setKeptForSource(removedId, new Set());
            }
            managedSources.delete(removedId);
          }
          for (const [port, pending] of pendingCleanups) {
            const managedElsewhere = managedSources.has(pending.sourceId);
            if (activeLoopbackPorts.has(port)) {
              pendingCleanups.delete(port);
              if (!managedElsewhere) {
                yield* setKeptForSource(pending.sourceId, new Set());
              }
              continue;
            }
            if (devServerBlocked) {
              pendingCleanups.delete(port);
              continue;
            }
            const owned = yield* isOwnedLoopbackPort(pending.port, pending.host);
            if (!owned) {
              keepOwnerPorts.add(String(port));
              continue;
            }
            const cleanup = yield* releaseKeepsOnHub(pending.sourceId, pending.config, {
              skipLocalState: managedElsewhere,
            });
            if (cleanup.ok) {
              pendingCleanups.delete(port);
              if (!managedElsewhere) {
                yield* setKeptForSource(pending.sourceId, new Set());
              }
            } else {
              keepOwnerPorts.add(String(port));
              yield* Effect.logWarning("hub routing cleanup deferred after hub error", {
                sourceId: pending.sourceId,
                port,
                error: cleanup.error,
              });
            }
          }
          for (const key of nextStatuses.keys()) {
            if (!activeSourceIds.has(key)) nextStatuses.delete(key);
          }
          pruneRemovedOwnerMarkers(keepOwnerPorts, nowIso);
          lastFullAtMs = nowMs;
          lastQuickAtMs = nowMs;
        }
        yield* Ref.set(hubStatusesRef, nextStatuses);
      }),
    );
  });

  const runQuickUnkeep = Effect.fn("HubRouting.runQuickUnkeep")(function* (
    targetOrigin?: string,
    quickOptions?: { readonly skipModelReread?: boolean | undefined },
  ) {
    return yield* passLock.withPermits(1)(
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const resolved = yield* resolvePolicyState();
        if (!resolved.policy.enabled || resolved.paused || !resolved.policy.fableReserve) {
          if (!targetOrigin) lastQuickAtMs = nowMs;
          return false;
        }
        const targetNormalized = targetOrigin ? normalizedLoopbackEndpoint(targetOrigin) : null;
        const sources = resolved.settings?.usageLimitSources ?? {};
        const classified = yield* classifySources(sources, true, false);
        let releasedAny = false;

        for (const item of classified) {
          if (!item.eligible || !item.loopback) continue;
          if (targetOrigin) {
            const matches =
              item.loopback.origin === targetOrigin ||
              (targetNormalized !== null && item.loopback.port === targetNormalized.port);
            if (!matches) continue;
          }
          const managementKey = yield* options.readManagementKey(item.config);
          if (!managementKey) continue;
          const hub: CliproxyHub = { url: item.config.url, managementKey };
          const filesResult = yield* options.api.authFiles(hub).pipe(Effect.result);
          if (filesResult._tag === "Failure") continue;

          const claudeAccounts: HubRoutingInputAccount[] = filesResult.success
            .filter(
              (file): file is AuthFile & { readonly provider: "claude" } =>
                isConfigurableRoutableAccount(file) && file.provider === "claude",
            )
            .map((file) => ({
              id: file.id,
              name: file.name ?? file.id,
              provider: "claude",
              email: file.email,
              currentPriority: numericField(file.priority),
              disabled: file.disabled ?? false,
              unavailable: file.unavailable === true,
              cooldowns: parseCooldowns(file.cooldowns),
              weekly: extractWeeklyFromAuthFile(file),
              excludedModels: readLocalExcludedModels(file.path),
            }));

          const owner = exclusionOwner(item.sourceId, item.config.url);
          const toRelease = planHubQuickUnkeep(
            claudeAccounts.map((account) => ({
              ...account,
              ownedExclusions: owner.owns(account.id, account.excludedModels),
            })),
            nowMs,
            resolved.policy.rules,
          );
          if (toRelease.length === 0) continue;

          const releasedIds = new Set<string>();
          yield* options.lock.withPermits(1)(
            Effect.gen(function* () {
              for (const entry of toRelease) {
                const res = yield* options.api
                  .setAccountFields(hub, entry.name, { excluded_models: null })
                  .pipe(Effect.result);
                if (res._tag === "Success") {
                  releasedIds.add(entry.id);
                  releasedAny = true;
                  owner.stage(entry.id, null, DateTime.formatIso(yield* DateTime.now))?.(true);
                }
              }
              if (releasedIds.size > 0) {
                yield* Ref.update(keptMapRef, (prev) => {
                  const next = new Map(prev);
                  const existing = new Set(next.get(item.sourceId) ?? []);
                  for (const id of releasedIds) existing.delete(id);
                  if (existing.size === 0) next.delete(item.sourceId);
                  else next.set(item.sourceId, existing);
                  return next;
                });
                const patch = new Map(
                  [...releasedIds].map((id) => [id, { keptForFable: false }] as const),
                );
                yield* options
                  .patchLocalStates(item.sourceId, patch)
                  .pipe(Effect.ignoreCause({ log: true }));
                yield* clearKeptInStatuses(item.sourceId, releasedIds);
              }
            }),
          );
          if (releasedIds.size > 0 && !quickOptions?.skipModelReread) {
            // Refresh model lists outside refreshLock so pooled usage reflects newly unkept non-Fable models.
            const rereadStartedAtIso = DateTime.formatIso(yield* DateTime.now);
            const reread = yield* options.api.readAccounts(hub).pipe(Effect.result);
            if (reread._tag === "Success") {
              yield* options
                .publishSourceSnapshot(
                  item.sourceId,
                  item.config,
                  reread.success,
                  rereadStartedAtIso,
                )
                .pipe(Effect.ignoreCause({ log: true }));
            }
          }
        }

        if (!targetOrigin) lastQuickAtMs = nowMs;
        return releasedAny;
      }),
    );
  });

  const getSnapshot = Effect.fn("HubRouting.getSnapshot")(function* (): Effect.fn.Return<
    HubRoutingSnapshot,
    HubRoutingError
  > {
    const resolved = yield* resolvePolicyState();
    const sources = resolved.settings?.usageLimitSources ?? {};
    const classified = yield* classifySources(sources, resolved.policy.enabled, resolved.paused);
    const cached = yield* Ref.get(hubStatusesRef);
    const hubs: HubRoutingSourceStatus[] = classified.map((item) => {
      const existing = cached.get(item.sourceId);
      if (existing && existing.eligible === item.eligible && existing.reason === item.reason) {
        return existing;
      }
      return {
        sourceId: item.sourceId,
        label: item.label,
        url: item.config.url,
        eligible: item.eligible,
        ...(item.reason ? { reason: item.reason } : {}),
        warnings: existing?.warnings ?? [],
        accounts: existing?.accounts ?? [],
        ...(existing?.lastRunAt ? { lastRunAt: existing.lastRunAt } : {}),
        ...(existing?.appliedPolicySavedAt
          ? { appliedPolicySavedAt: existing.appliedPolicySavedAt }
          : {}),
        ...(existing?.lastError ? { lastError: existing.lastError } : {}),
      };
    });
    return {
      policy: resolved.policy,
      source: resolved.source,
      fleetConnected: resolved.fleetConnected,
      writable: resolved.writable,
      paused: resolved.paused,
      devServerBlocked,
      hubs,
    };
  });

  const savePolicy = Effect.fn("HubRouting.savePolicy")(function* (
    input: HubRoutingSaveInput,
  ): Effect.fn.Return<HubRoutingSnapshot, HubRoutingError> {
    for (const pattern of [...input.tiers.claude, ...input.tiers.codex]) {
      const invalid = validateHubRoutingPattern(pattern);
      if (invalid) {
        return yield* new HubRoutingError({
          message: `Invalid routing pattern "${pattern}": ${invalid.replaceAll("_", " ")}.`,
        });
      }
    }
    const resolved = yield* resolvePolicyState();
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const nextPolicy: HubRoutingPolicy = {
      version: 1,
      enabled: input.enabled,
      tiers: {
        claude: [...input.tiers.claude],
        codex: [...input.tiers.codex],
      },
      ...((input.rules ?? resolved.policy.rules)
        ? { rules: input.rules ?? resolved.policy.rules! }
        : {}),
      fableReserve: input.fableReserve,
      savedAt: nowIso,
    };

    if (resolved.fleetConnected && Option.isSome(fleetProfile)) {
      const saved = yield* fleetProfile.value
        .saveHubRoutingPolicy(nextPolicy)
        .pipe(Effect.mapError((error) => new HubRoutingError({ message: error.message })));
      lastSyncedFleetSavedAt = saved.savedAt;
    } else {
      const updated = yield* settingsService
        .updateSettings({ mtalkHubRoutingLocalPolicy: nextPolicy })
        .pipe(
          Effect.mapError(
            () => new HubRoutingError({ message: "Could not save local routing policy." }),
          ),
        );
      prevSettingsSig = settingsRoutingSignature(updated);
    }

    yield* runFullPass().pipe(Effect.ignoreCause({ log: true }));
    return yield* getSnapshot();
  });

  const runNow = Effect.fn("HubRouting.runNow")(function* (
    input: HubRoutingRunInput,
  ): Effect.fn.Return<HubRoutingSnapshot, HubRoutingError> {
    yield* runFullPass(input.sourceId).pipe(Effect.ignoreCause({ log: true }));
    return yield* getSnapshot();
  });

  const annotateHubStates = Effect.fn("HubRouting.annotateHubStates")(function* (
    sourceId: UsageLimitSourceId,
    states: ReadonlyArray<UsageHubAccountState>,
  ) {
    const kept = (yield* Ref.get(keptMapRef)).get(sourceId);
    if (!kept || kept.size === 0) return states;
    return states.map((state) => (kept.has(state.id) ? { ...state, keptForFable: true } : state));
  });

  if (options.startBackgroundLoops !== false) {
    // Wall-clock-checked scheduler: gated only on suspend (never screen lock or foreground leases).
    yield* Effect.forever(
      Effect.sleep(TICK_INTERVAL_MS).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            if (Option.isSome(hostPowerMonitor)) {
              const power = yield* hostPowerMonitor.value.snapshot;
              if (power.suspended) return;
            }
            const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
            if (nowMs - lastFullAtMs >= FULL_INTERVAL_MS) {
              yield* runFullPass();
            } else if (nowMs - lastQuickAtMs >= QUICK_INTERVAL_MS) {
              yield* runQuickUnkeep();
            }
          }),
        ),
        Effect.ignoreCause({ log: true }),
      ),
    ).pipe(Effect.forkScoped);

    // Wake from sleep: catch up immediately.
    if (Option.isSome(hostPowerMonitor)) {
      let wasSuspended = false;
      yield* hostPowerMonitor.value.streamChanges.pipe(
        Stream.runForEach((power) =>
          Effect.gen(function* () {
            const woke = wasSuspended && !power.suspended;
            wasSuspended = power.suspended;
            if (woke) {
              yield* runQuickUnkeep();
              yield* runFullPass();
            }
          }).pipe(Effect.ignoreCause({ log: true })),
        ),
        Effect.forkScoped,
      );
    }

    // Synced fleet hub-routing.json change (including sign-out to null): apply immediately.
    if (Option.isSome(fleetProfile)) {
      const initialFleet = yield* fleetProfile.value.hubRoutingState.pipe(
        Effect.orElseSucceed(() => ({
          policy: null as HubRoutingPolicy | null,
          fleetConnected: false,
          writable: false,
        })),
      );
      lastSyncedFleetSavedAt = initialFleet.policy?.savedAt ?? null;
      yield* fleetProfile.value.hubRoutingChanges.pipe(
        Stream.runForEach((report) =>
          Effect.gen(function* () {
            const savedAt = report.policy?.savedAt ?? null;
            if (savedAt === lastSyncedFleetSavedAt) return;
            lastSyncedFleetSavedAt = savedAt;
            yield* runFullPass();
          }).pipe(Effect.ignoreCause({ log: true })),
        ),
        Effect.forkScoped,
      );
    }

    // Settings change (pause toggle, local policy, or source enabled/removed): apply/clean up immediately.
    const settingsChanges = yield* settingsService.subscribeChanges;
    yield* settingsChanges.pipe(
      Stream.map(settingsRoutingSignature),
      Stream.runForEach((signature) =>
        Effect.gen(function* () {
          if (signature === prevSettingsSig) return;
          prevSettingsSig = signature;
          yield* runFullPass();
        }).pipe(Effect.ignoreCause({ log: true })),
      ),
      Effect.forkScoped,
    );
  }

  return {
    getSnapshot,
    savePolicy,
    runNow,
    runFullPass,
    runQuickUnkeep,
    annotateHubStates,
  };
});

export { isNotFableExclusions };
