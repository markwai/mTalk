import { configuredProductHome, defaultProductHome } from "@t3tools/shared/productHome";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Keep login identifiers out of the local ownership file.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads non-secret excluded_models and writes ownership marker in ~/.velo/userdata/.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Path helpers for local state dir and ownership marker.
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
import { normalizeHostname } from "@t3tools/shared/hostClassification";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  accountTakesNonFable,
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
import {
  hubEndpoint,
  isUsageLoopbackHost,
  normalizedUsageHubUrl,
} from "@t3tools/shared/mtalk/usage/sources";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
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

interface OwnerMarker {
  readonly sourceId: string;
  readonly url: string;
  readonly paused: boolean;
  readonly exclusions?: readonly {
    readonly identity: string;
    readonly fileIdHash?: string;
    readonly models: readonly string[];
    readonly missing?: boolean;
  }[];
  readonly updatedAt: string;
}

function hasPendingExclusions(marker: OwnerMarker | undefined) {
  return marker?.exclusions?.some((claim) => !claim.missing) ?? false;
}

export interface HubRoutingOwnersFile {
  readonly version: 1;
  readonly updatedAt: string;
  readonly hubs: Readonly<Record<string, OwnerMarker>>;
  readonly additionalHubs?: readonly OwnerMarker[];
}

// Installed v1 hubs can have an unpaused marker without per-login reservation records.
function needsHubCleanup(marker: OwnerMarker | undefined) {
  return marker?.paused === false || hasPendingExclusions(marker);
}

function fingerprint(value: string) {
  return NodeCrypto.createHash("sha256").update(value).digest("hex");
}

function loginIdentity(file: AuthFile, allowMissing = false) {
  if (!file.path || !NodePath.isAbsolute(file.path)) return;
  // A hub may rewrite a credential atomically. Bind to its resolved path, not the inode or timestamp.
  let path: string;
  try {
    path = NodeFS.realpathSync(file.path);
  } catch {
    if (!allowMissing) return;
    try {
      path = NodePath.join(
        NodeFS.realpathSync(NodePath.dirname(file.path)),
        NodePath.basename(file.path),
      );
    } catch {
      return;
    }
  }
  return fingerprint(
    JSON.stringify([
      path,
      file.id,
      file.name ?? file.id,
      file.provider,
      file.auth_index,
      file.email?.trim().toLowerCase() ?? "",
      file.id_token?.chatgpt_account_id?.trim() ?? "",
    ]),
  );
}

function defaultStateDir(): string {
  return NodePath.resolve(configuredProductHome(process.env) ?? defaultProductHome(), "userdata");
}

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
  return hubEndpoint(parsed);
}

function normalizedLoopbackEndpoint(rawUrl: string): {
  readonly endpoint: string;
  readonly host: string;
  readonly port: number;
} | null {
  const parsed = URL.parse(rawUrl);
  if (!parsed || !/^https?:$/.test(parsed.protocol)) return null;
  if (!isUsageLoopbackHost(parsed.hostname)) return null;
  const host = normalizeHostname(parsed.hostname);
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return {
    endpoint: hubEndpointOf(rawUrl)!,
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

function isConfigurableFile(account: AuthFile) {
  return !account.runtime_only && account.source === "file" && !account.oauth_provider;
}

function fileAvailability(file: AuthFile) {
  return {
    disabled: file.disabled ?? false,
    unavailable: file.unavailable === true,
    cooldowns: parseCooldowns(file.cooldowns),
    weekly: extractWeeklyFromAuthFile(file),
  };
}

function isConfigurableRoutableAccount(account: AuthFile): account is AuthFile & {
  readonly provider: HubRoutingProvider;
} {
  return (
    isConfigurableFile(account) &&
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

function readOwnersFile(filePath: string) {
  const markers = new Map<string, OwnerMarker>();
  try {
    const raw = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as Partial<HubRoutingOwnersFile>;
    if (raw.version !== 1 || !raw.hubs || typeof raw.hubs !== "object" || Array.isArray(raw.hubs))
      return markers;
    const add = (entry: OwnerMarker, port?: string) => {
      const target = entry && normalizedLoopbackEndpoint(entry.url);
      if (!target || typeof entry.sourceId !== "string" || (port && String(target.port) !== port))
        return;
      if (typeof entry.paused !== "boolean" || typeof entry.updatedAt !== "string") return;
      if (entry.exclusions === undefined) {
        markers.set(target.endpoint, entry);
      } else if (Array.isArray(entry.exclusions)) {
        markers.set(target.endpoint, {
          ...entry,
          exclusions: entry.exclusions.filter(
            (claim) => typeof claim?.identity === "string" && Array.isArray(claim.models),
          ),
        });
      }
    };
    if (Array.isArray(raw.additionalHubs)) for (const entry of raw.additionalHubs) add(entry);
    for (const [port, entry] of Object.entries(raw.hubs)) add(entry, port);
  } catch {
    // Missing or unreadable markers never confer ownership.
  }
  return markers;
}

function stageOwnersFile(
  filePath: string,
  markers: ReadonlyMap<string, OwnerMarker>,
  updatedAt: string,
  flush = false,
) {
  // The retired priority script looks up hubs by port, even when multiple paths share a listener.
  const hubs: Record<string, OwnerMarker> = {};
  const additionalHubs: OwnerMarker[] = [];
  for (const entry of markers.values()) {
    const port = normalizedLoopbackEndpoint(entry.url)!.port;
    if (hubs[port]) additionalHubs.push(hubs[port]);
    hubs[port] = entry;
  }
  const data: HubRoutingOwnersFile = {
    version: 1,
    updatedAt,
    hubs,
    ...(additionalHubs.length ? { additionalHubs } : {}),
  };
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

function settingsRoutingSignature(settings: ServerSettings | null): string {
  if (!settings) return "";
  return JSON.stringify({
    paused: settings.mtalkHubRoutingPaused,
    local: settings.mtalkHubRoutingLocalPolicy?.savedAt ?? null,
    sources: Object.entries(settings.usageLimitSources)
      .filter(([, value]) => value.kind === "cliproxy")
      .map(([id, value]) => [
        id,
        value.enabled,
        value.url,
        value.managementKeyFile,
        fingerprint(JSON.stringify(value.managementKey)),
      ]),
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
    endpoint: string,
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
  const keptBySource = new Map<
    UsageLimitSourceId,
    { readonly endpoint: string; readonly ids: ReadonlySet<string> }
  >();
  const managedSources = new Map<
    UsageLimitSourceId,
    {
      readonly config: UsageLimitSourceConfig;
      readonly port: number;
      readonly host: string;
      readonly endpoint: string;
    }
  >();
  const pendingCleanups = new Map<
    string,
    {
      readonly sourceId: UsageLimitSourceId;
      readonly config: UsageLimitSourceConfig;
      readonly port: number;
      readonly host: string;
    }
  >();

  // A removed source's file or secret reference can be reused for a different hub.
  // A deferred read may use only a key authorized while that exact endpoint was configured.
  const authorizedKeys = new Map<string, string>();
  const routingKey = Effect.fn("HubRouting.routingKey")(function* (
    sourceId: UsageLimitSourceId,
    config: UsageLimitSourceConfig,
    retired = false,
  ) {
    const key = yield* options.readManagementKey(config);
    if (!key) return "";
    const endpoint = hubEndpointOf(config.url)!;
    const digest = fingerprint(key);
    if (retired) {
      if (
        !config.managementKeyFile &&
        typeof config.managementKey === "string" &&
        config.managementKey === key
      )
        return key;
      return authorizedKeys.get(endpoint) === digest ? key : "";
    }
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!Equal.equals(settings?.usageLimitSources[sourceId], config)) return "";
    authorizedKeys.set(endpoint, digest);
    return key;
  });

  // A settings edit can remove a source before the first scheduled pass. Only settings can supply its key.
  if (ownersPath && !devServerBlocked) {
    const markers = readOwnersFile(ownersPath);
    if ([...markers.values()].some(needsHubCleanup)) {
      const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
      for (const [id, config] of Object.entries(settings?.usageLimitSources ?? {})) {
        const target = config.kind === "cliproxy" && normalizedLoopbackEndpoint(config.url);
        if (target && needsHubCleanup(markers.get(target.endpoint))) {
          managedSources.set(id as UsageLimitSourceId, { config, ...target });
        }
      }
    }
  }

  function isClaimedByMtalk(sourceId: UsageLimitSourceId, endpoint: string): boolean {
    if (managedSources.get(sourceId)?.endpoint === endpoint) return true;
    const marker = ownersPath ? readOwnersFile(ownersPath).get(endpoint) : undefined;
    return needsHubCleanup(marker) || (marker?.sourceId === sourceId && !marker.exclusions?.length);
  }

  let lastFullAtMs = Number.NEGATIVE_INFINITY;
  let lastQuickAtMs = Number.NEGATIVE_INFINITY;
  let lastSyncedFleetSavedAt: string | null = null;
  let prevSettingsSig: string | null = null;

  const resolvePolicyState = Effect.fn("HubRouting.resolvePolicyState")(function* () {
    const fleetReport = Option.isSome(fleetProfile)
      ? yield* fleetProfile.value.hubRoutingState.pipe(
          Effect.orElseSucceed(() => ({
            policy: null as HubRoutingPolicy | null,
            fleetConnected: false,
            writable: false,
          })),
        )
      : { policy: null as HubRoutingPolicy | null, fleetConnected: false, writable: false };

    const settings = yield* settingsService.getSettings.pipe(
      Effect.orElseSucceed((): ServerSettings | null => null),
    );
    const paused = settings?.mtalkHubRoutingPaused === true;
    const localPolicy = settings?.mtalkHubRoutingLocalPolicy ?? null;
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

  // The account listing and earlier PATCHes can outlive a pause, source edit or key rotation.
  // For a removed hub only the captured config can supply the original endpoint's key.
  const guardForPass = (initial: Effect.Success<ReturnType<typeof resolvePolicyState>>) => {
    const signature = settingsRoutingSignature(initial.settings);
    return Effect.fn("HubRouting.canWrite")(function* (
      config: UsageLimitSourceConfig,
      hub: CliproxyHub,
    ) {
      if ((yield* options.readManagementKey(config)) !== hub.managementKey) return false;
      const current = yield* resolvePolicyState();
      return (
        current.settings !== null &&
        settingsRoutingSignature(current.settings) === signature &&
        Equal.equals(current.policy, initial.policy)
      );
    });
  };

  const updateOwnerMarker = (
    entry: { readonly sourceId: string; readonly url: string; readonly paused: boolean },
    nowIso: string,
  ) => {
    if (devServerBlocked || !ownersPath) return;
    const markers = readOwnersFile(ownersPath);
    const key = normalizedLoopbackEndpoint(entry.url)!.endpoint;
    const previous = markers.get(key);
    markers.set(key, { ...(previous ?? { exclusions: [] }), ...entry, updatedAt: nowIso });
    stageOwnersFile(ownersPath, markers, nowIso)?.(true);
  };

  function installedClaims(
    marker: OwnerMarker | undefined,
    files: readonly AuthFile[],
  ): NonNullable<OwnerMarker["exclusions"]> {
    if (marker?.exclusions !== undefined) return marker.exclusions;
    if (!marker || marker.paused) return [];
    // Old markers covered a whole endpoint. An empty models array defers a listed,
    // unreadable file's one-time default check and cannot authorize a write or transfer.
    return files.flatMap((file) => {
      if (file.provider !== "claude" || !isConfigurableFile(file)) return [];
      const identity = loginIdentity(file, true);
      if (!identity) return [];
      const models = readLocalExcludedModels(file.path);
      if (models && !isNotFableExclusions(models)) return [];
      return [{ identity, fileIdHash: fingerprint(file.id), models: models ?? [] }];
    });
  }

  const exclusionOwner = (
    sourceId: UsageLimitSourceId,
    url: string,
    files: readonly AuthFile[],
    now: string,
    mode: "routing" | "cleanup" = "routing",
  ) => {
    const key = normalizedLoopbackEndpoint(url)!.endpoint;
    const markers = ownersPath ? readOwnersFile(ownersPath) : new Map<string, OwnerMarker>();
    const old = markers.get(key);
    const records = installedClaims(old, files);
    const awaitingListing =
      old?.paused === false &&
      old.exclusions === undefined &&
      !files.some((file) => file.provider === "claude" && isConfigurableFile(file));
    const identities = new Map<string, string>();
    const byIdentity = new Map<string, string>();
    const visibleFiles = new Set<string>();
    const unresolved = new Set<string>();
    const excluded = new Map<string, readonly string[] | undefined>();
    for (const file of files) {
      const fileId = fingerprint(file.id);
      visibleFiles.add(fileId);
      if (file.provider !== "claude" || !isConfigurableFile(file)) continue;
      const identity = loginIdentity(file);
      if (!identity) {
        unresolved.add(fileId);
        continue;
      }
      identities.set(file.id, identity);
      byIdentity.set(identity, file.id);
      excluded.set(file.id, readLocalExcludedModels(file.path));
    }
    // A source ID may change during hub replacement. The endpoint, login and exact
    // exclusions must still match. A missing file is inconclusive, a reused ID is not.
    const retained = records.flatMap((record) => {
      const id = byIdentity.get(record.identity);
      if (id === undefined) {
        if (record.fileIdHash && unresolved.has(record.fileIdHash)) return record;
        if (!record.fileIdHash || visibleFiles.has(record.fileIdHash)) return [];
        // Only a cleanup pass can retire a retry. Active routing may see a transient omission.
        return mode === "cleanup" && !record.missing ? { ...record, missing: true } : record;
      }
      const models = excluded.get(id);
      if (models !== undefined && !record.models.length) {
        return isNotFableExclusions(models) ? { ...record, models, missing: false } : [];
      }
      if (models !== undefined && !sameExclusions(models, record.models)) return [];
      return record.missing ? { ...record, missing: false } : record;
    });
    if (
      old &&
      ownersPath &&
      !devServerBlocked &&
      !awaitingListing &&
      (old.exclusions === undefined ||
        retained.length !== records.length ||
        retained.some((record, i) => record !== records[i]))
    ) {
      markers.set(key, { ...old, exclusions: retained, updatedAt: now });
      stageOwnersFile(ownersPath, markers, now)?.(true);
    }
    return {
      excluded,
      identities,
      owns: (id: string) =>
        excluded.get(id) !== undefined &&
        retained.some((entry) => entry.identity === identities.get(id)),
      pending: () =>
        awaitingListing ||
        (!!ownersPath && hasPendingExclusions(readOwnersFile(ownersPath).get(key))),
      stage: (id: string, models: readonly string[] | null, at: string) => {
        const identity = identities.get(id);
        if (!identity || !ownersPath || devServerBlocked) return;
        const current = readOwnersFile(ownersPath);
        const previous = current.get(key);
        const claims = previous?.exclusions ?? [];
        const next = claims.filter((entry) => entry.identity !== identity);
        if (models) next.push({ identity, fileIdHash: fingerprint(id), models });
        else if (next.length === claims.length) return;
        current.set(key, {
          sourceId,
          url,
          paused: previous?.paused ?? false,
          updatedAt: at,
          exclusions: next,
        });
        return stageOwnersFile(ownersPath, current, at, models !== null);
      },
    };
  };

  // The lock only covers Velo. A login can change during another login's PATCH.
  const recheckExclusion = Effect.fn("HubRouting.recheckExclusion")(function* (
    hub: CliproxyHub,
    sourceId: UsageLimitSourceId,
    previous: ReturnType<typeof exclusionOwner>,
    id: string,
    check?: {
      readonly spares: ReadonlySet<string> | undefined;
      readonly rules: HubRoutingPolicy["rules"];
    },
  ) {
    const result = yield* options.api.authFiles(hub).pipe(Effect.result);
    if (result._tag === "Failure") return;
    const now = yield* DateTime.now;
    const current = exclusionOwner(sourceId, hub.url, result.success, DateTime.formatIso(now));
    let unchanged = false;
    let needsSpare = check?.spares !== undefined;
    for (const file of result.success) {
      if (file.id !== id && !(needsSpare && check?.spares?.has(file.id))) continue;
      if (!isConfigurableRoutableAccount(file) || file.provider !== "claude") continue;
      const before = previous.excluded.get(file.id);
      const after = current.excluded.get(file.id);
      if (
        before &&
        after &&
        previous.identities.get(file.id) === current.identities.get(file.id) &&
        (before.length === 0 ? after.length === 0 : sameExclusions(after, before)) &&
        previous.owns(file.id) === current.owns(file.id)
      ) {
        if (file.id === id) unchanged = true;
        if (
          needsSpare &&
          check?.spares?.has(file.id) &&
          after.length === 0 &&
          accountTakesNonFable(fileAvailability(file), DateTime.toEpochMillis(now), check.rules)
        )
          needsSpare = false;
      }
    }
    return needsSpare ? undefined : unchanged;
  });

  const pruneRemovedOwnerMarkers = (keep: ReadonlySet<string>, nowIso: string) => {
    if (devServerBlocked || !ownersPath) return;
    const markers = readOwnersFile(ownersPath);
    let changed = false;
    for (const [key, entry] of markers) {
      // A removed v1 hub cannot be inspected until its original URL and credential are restored.
      if (keep.has(key) || (!entry.paused && entry.exclusions === undefined)) continue;
      if (!entry.exclusions?.length) {
        markers.delete(key);
      } else if (!entry.paused && !hasPendingExclusions(entry)) {
        // Cleanup finished with only absent logins. Retain their identities without polling on restart.
        markers.set(key, { ...entry, paused: true, updatedAt: nowIso });
      } else {
        continue;
      }
      changed = true;
    }
    if (changed) stageOwnersFile(ownersPath, markers, nowIso)?.(true);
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

  function keptForSource(sourceId: UsageLimitSourceId, endpoint: string | null) {
    const kept = keptBySource.get(sourceId);
    return kept?.endpoint === endpoint ? kept.ids : undefined;
  }

  function clearKeptForSource(sourceId: UsageLimitSourceId, endpoint: string | null) {
    if (keptForSource(sourceId, endpoint)) keptBySource.delete(sourceId);
  }

  function setKeptForSource(
    sourceId: UsageLimitSourceId,
    endpoint: string,
    ids: ReadonlySet<string>,
  ) {
    if (ids.size === 0) clearKeptForSource(sourceId, endpoint);
    else keptBySource.set(sourceId, { endpoint, ids });
  }

  const clearKeptInStatuses = (
    sourceId: UsageLimitSourceId,
    endpoint: string,
    releasedIds: ReadonlySet<string>,
  ) =>
    Ref.update(hubStatusesRef, (prev) => {
      const existing = prev.get(sourceId);
      if (!existing || hubEndpointOf(existing.url) !== endpoint || releasedIds.size === 0)
        return prev;
      const next = new Map(prev);
      next.set(sourceId, {
        ...existing,
        accounts: existing.accounts.map((account) =>
          releasedIds.has(account.id) ? { ...account, keptForFable: false } : account,
        ),
      });
      return next;
    });

  // A file ID can be reused. Drop stale badges only after a readable listing
  // proves that the login or its exclusions no longer match our claim.
  const clearUnownedBadges = Effect.fn("HubRouting.clearUnownedBadges")(function* (
    sourceId: UsageLimitSourceId,
    endpoint: string,
    owner: ReturnType<typeof exclusionOwner>,
  ) {
    const kept = keptForSource(sourceId, endpoint);
    if (!kept) return;
    const stale = new Set(
      [...kept].filter((id) => owner.excluded.get(id) !== undefined && !owner.owns(id)),
    );
    if (!stale.size) return;
    yield* options.lock.withPermits(1)(
      Effect.gen(function* () {
        setKeptForSource(sourceId, endpoint, new Set([...kept].filter((id) => !stale.has(id))));
        const patch = new Map([...stale].map((id) => [id, { keptForFable: false }] as const));
        yield* options
          .patchLocalStates(sourceId, patch, endpoint)
          .pipe(Effect.ignoreCause({ log: true }));
        yield* clearKeptInStatuses(sourceId, endpoint, stale);
      }),
    );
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
      const duplicateKey = normalizedUsageHubUrl(config.url);
      if (seenEndpoints.has(duplicateKey)) {
        results.push({ sourceId, config, label, eligible: false, reason: "duplicate", loopback });
        continue;
      }
      seenEndpoints.add(duplicateKey);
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

  // Loopback aliases collide for duplicate prevention, but can serve different hubs. A
  // replacement may take only claims proved by its own file, login and current exclusions.
  const transferAliasClaims = Effect.fn("HubRouting.transferAliasClaims")(function* (
    classified: Effect.Success<ReturnType<typeof classifySources>>,
    now: string,
    targetSourceId?: UsageLimitSourceId,
  ) {
    const deferred = new Set<string>();
    if (!ownersPath || devServerBlocked) return deferred;
    const markers = readOwnersFile(ownersPath);
    if (!markers.size) return deferred;
    for (const { sourceId, config, loopback, reason } of classified) {
      if (!loopback || (targetSourceId && sourceId !== targetSourceId)) continue;
      if (reason === "duplicate") continue;
      const key = loopback.endpoint;
      const group = normalizedUsageHubUrl(key);
      const aliases = [...markers].filter(
        ([other, marker]) =>
          other !== key &&
          normalizedUsageHubUrl(other) === group &&
          (config.enabled && !reason ? marker.exclusions?.length : hasPendingExclusions(marker)),
      );
      if (!aliases.length) continue;
      if (reason === "ownership-unverified") {
        deferred.add(group);
        continue;
      }
      if (!config.enabled) {
        if (
          classified.some(
            (item) => item.config.enabled && normalizedUsageHubUrl(item.config.url) === group,
          )
        )
          continue;
        if (!(yield* isOwnedLoopbackPort(loopback.port, loopback.host))) {
          deferred.add(group);
          continue;
        }
      }
      const managementKey = yield* routingKey(sourceId, config);
      if (!managementKey) {
        deferred.add(group);
        continue;
      }
      const result = yield* options.api
        .authFiles({ url: config.url, managementKey })
        .pipe(Effect.result);
      if (result._tag === "Failure") {
        deferred.add(group);
        continue;
      }
      const files = new Map<string, readonly string[] | undefined>();
      for (const file of result.success) {
        if (file.provider !== "claude" || !isConfigurableFile(file)) continue;
        const identity = loginIdentity(file);
        const key = identity ?? loginIdentity(file, true);
        if (key) files.set(key, identity ? readLocalExcludedModels(file.path) : undefined);
      }
      for (const [other, marker] of aliases) {
        const claims = marker.exclusions!;
        if (claims.some(({ identity }) => files.has(identity) && !files.get(identity))) {
          deferred.add(group);
          continue;
        }
        // The same physical login with an explicit override retires the old claim.
        // Otherwise old cleanup could undo a new reservation or a later manual edit.
        const remaining = claims.filter((claim) => {
          const models = files.get(claim.identity);
          return models === undefined || (!claim.models.length && isNotFableExclusions(models));
        });
        if (remaining.length === claims.length) continue;
        const moved = claims.filter((claim) =>
          sameExclusions(files.get(claim.identity), claim.models),
        );
        if (remaining.length)
          markers.set(other, { ...marker, exclusions: remaining, updatedAt: now });
        else markers.delete(other);
        if (moved.length) {
          const current = markers.get(key);
          const exclusions = installedClaims(current, result.success).filter(
            (claim) => !moved.some((m) => m.identity === claim.identity),
          );
          markers.set(key, {
            sourceId,
            url: config.url,
            paused: current?.paused ?? false,
            updatedAt: now,
            exclusions: [...exclusions, ...moved.map(({ missing: _, ...claim }) => claim)],
          });
        }
        if (!stageOwnersFile(ownersPath, markers, now)?.(true)) {
          // No subsequent alias has been reconciled against a durable record.
          for (const item of classified) deferred.add(normalizedUsageHubUrl(item.config.url));
          return deferred;
        }
        if (!remaining.some((claim) => !claim.missing)) {
          pendingCleanups.delete(other);
          for (const [id, managed] of managedSources) {
            if (managed.endpoint === other) {
              managedSources.delete(id);
              clearKeptForSource(id, other);
            }
          }
        }
      }
    }
    return deferred;
  });

  const releaseKeepsOnHub = Effect.fn("HubRouting.releaseKeepsOnHub")(function* (
    sourceId: UsageLimitSourceId,
    config: UsageLimitSourceConfig,
    canWrite: ReturnType<typeof guardForPass>,
    releaseOptions?: { readonly skipLocalState?: boolean | undefined },
  ): Effect.fn.Return<{
    readonly ok: boolean;
    readonly error?: string | undefined;
    readonly releasedIds: ReadonlySet<string>;
  }> {
    const managementKey = yield* routingKey(sourceId, config, releaseOptions?.skipLocalState);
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
    const owner = exclusionOwner(
      sourceId,
      config.url,
      filesResult.success,
      DateTime.formatIso(yield* DateTime.now),
      "cleanup",
    );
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
        excludedModels: owner.excluded.get(file.id),
        ownedExclusions: owner.owns(file.id),
      }));
    const toRelease = planHubReleaseAllKeeps(claudeAccounts);
    const endpoint = hubEndpointOf(config.url)!;
    if (!releaseOptions?.skipLocalState) yield* clearUnownedBadges(sourceId, endpoint, owner);
    if (toRelease.length === 0) {
      if (!releaseOptions?.skipLocalState) {
        clearKeptForSource(sourceId, endpoint);
      }
      return { ok: !owner.pending(), releasedIds: new Set() };
    }

    const releasedIds = new Set<string>();
    const remainingKept = new Set<string>();
    let releaseError: string | undefined;

    yield* options.lock.withPermits(1)(
      Effect.gen(function* () {
        for (const entry of toRelease) {
          const unchanged = yield* recheckExclusion(hub, sourceId, owner, entry.id);
          if (!unchanged || !(yield* canWrite(config, hub))) {
            if (unchanged !== false) remainingKept.add(entry.id);
            releaseError = "Could not verify exclusions before cleanup.";
            continue;
          }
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
          setKeptForSource(sourceId, endpoint, remainingKept);
          if (releasedIds.size > 0) {
            const patch = new Map(
              [...releasedIds].map((id) => [id, { keptForFable: false }] as const),
            );
            yield* options
              .patchLocalStates(sourceId, patch, endpoint)
              .pipe(Effect.ignoreCause({ log: true }));
          }
        }
      }),
    );

    if (!releaseOptions?.skipLocalState) {
      yield* clearKeptInStatuses(sourceId, endpoint, releasedIds);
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
      ok: releaseError === undefined && !owner.pending(),
      ...(releaseError ? { error: releaseError } : {}),
      releasedIds,
    };
  });

  const routeSingleHub = Effect.fn("HubRouting.routeSingleHub")(function* (input: {
    readonly canWrite: ReturnType<typeof guardForPass>;
    readonly sourceId: UsageLimitSourceId;
    readonly config: UsageLimitSourceConfig;
    readonly label: string;
    readonly port: number;
    readonly host: string;
    readonly endpoint: string;
    readonly policy: HubRoutingPolicy;
    readonly nowMs: number;
    readonly nowIso: string;
    readonly previousStatus: HubRoutingSourceStatus | undefined;
  }): Effect.fn.Return<HubRoutingSourceStatus> {
    const managementKey = yield* routingKey(input.sourceId, input.config);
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
    const expectedEndpoint = hubEndpointOf(input.config.url)!;
    const snapshots = yield* options.getSnapshots;
    const currentSnapshot = snapshots.find(
      (snapshot) => snapshot.id === input.sourceId && snapshot.endpoint === expectedEndpoint,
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

    const initialPriority = new Map<string, number>();
    const owner = exclusionOwner(input.sourceId, input.config.url, files, input.nowIso);
    const plannerInputs: HubRoutingInputAccount[] = configurable.map((file) => {
      const rawReading = liveAccounts.get(file.id);
      const reading = readingMatchesAccount(rawReading, file) ? rawReading : undefined;
      const { weekly: liveWeekly, fableUsedFraction } = extractLiveWeeklyAndFable(reading);
      const fallbackWeekly = liveWeekly ?? extractWeeklyFromAuthFile(file);
      const workspaceId = file.id_token?.chatgpt_account_id?.trim() || undefined;
      const excluded = owner.excluded.get(file.id);
      const priority = numericField(file.priority);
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
        ownedExclusions: owner.owns(file.id),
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
      configurable.map((file) => [file.id, file.provider === "claude" && owner.owns(file.id)]),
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
          hubEndpointOf(freshConfig.url) !== expectedEndpoint ||
          (plan.writes.length > 0 &&
            (yield* options.readManagementKey(freshConfig)) !== managementKey)
        ) {
          abortedBecauseChanged = true;
          return;
        }

        const localPatch = new Map<
          string,
          { readonly priority?: number | undefined; readonly keptForFable?: boolean | undefined }
        >();

        const spares = plan.writes.some((write) => write.excludedModels)
          ? new Set(
              plan.accounts
                .filter((a) => a.provider === "claude" && !a.keptForFable && !a.exhausted)
                .map((a) => a.id),
            )
          : undefined;
        for (const write of plan.writes) {
          if (write.excludedModels !== undefined) {
            const unchanged = yield* recheckExclusion(hub, input.sourceId, owner, write.id, {
              spares: write.excludedModels ? spares : undefined,
              rules: input.policy.rules,
            });
            if (!unchanged) {
              writeError = "Could not verify exclusions before routing.";
              if (unchanged === undefined) break;
              confirmedKept.set(write.id, false);
              continue;
            }
          }
          if (!(yield* input.canWrite(input.config, hub))) {
            abortedBecauseChanged = true;
            break;
          }
          // Flush the new marker before PATCH, but publish it only after the hub acknowledges it.
          const finish =
            write.excludedModels !== undefined
              ? owner.stage(write.id, write.excludedModels, input.nowIso)
              : undefined;
          let excludedModels = write.excludedModels;
          if (write.excludedModels && !finish) {
            writeError = "Cannot save ownership for exclusions. Check the local state directory.";
            if (write.priority === undefined) continue;
            excludedModels = undefined;
          }
          const patch = options.api
            .setAccountFields(hub, write.name, {
              ...(write.priority !== undefined ? { priority: write.priority } : {}),
              ...(excludedModels !== undefined ? { excluded_models: excludedModels } : {}),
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
              excludedModels !== undefined ? excludedModels !== null : confirmedKept.get(write.id);
            if (write.priority !== undefined) confirmedPriority.set(write.id, write.priority);
            if (excludedModels !== undefined) {
              exclusionsMutated = true;
              confirmedKept.set(write.id, excludedModels !== null);
            }
            localPatch.set(write.id, {
              ...(nextPriority !== undefined ? { priority: nextPriority } : {}),
              ...(write.provider === "claude" ? { keptForFable: nextKept === true } : {}),
            });
          } else {
            writeError = res.failure.detail;
          }
        }

        const prevKept = keptForSource(input.sourceId, expectedEndpoint);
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
        setKeptForSource(input.sourceId, expectedEndpoint, keptIds);

        if (localPatch.size > 0) {
          yield* options
            .patchLocalStates(input.sourceId, localPatch, expectedEndpoint)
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

    // A later write can be cancelled after the first reservation has already been applied.
    if (!abortedBecauseChanged || exclusionsMutated) {
      managedSources.set(input.sourceId, {
        config: input.config,
        port: input.port,
        host: input.host,
        endpoint: input.endpoint,
      });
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

    if (!writeError) {
      updateOwnerMarker(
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
      warnings: [
        ...plan.warnings,
        ...([...owner.excluded].some(
          ([id, models]) => isNotFableExclusions(models) && !owner.owns(id),
        )
          ? [
              "An existing list blocks Haiku, Opus and Sonnet. Check the hub and remove any old Fable restrictions you no longer want.",
            ]
          : []),
      ],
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
        const canWrite = guardForPass(resolved);
        if (!resolved.settings) return;
        prevSettingsSig = settingsRoutingSignature(resolved.settings);
        const sources = resolved.settings.usageLimitSources;
        const classified = yield* classifySources(
          sources,
          resolved.policy.enabled,
          resolved.paused,
        );

        const deferred = yield* transferAliasClaims(classified, nowIso, targetSourceId);
        const nextStatuses = new Map(yield* Ref.get(hubStatusesRef));
        const keepOwners = new Set<string>();
        const activeSourceIds = new Set<UsageLimitSourceId>();
        // A configured replacement owns cleanup even when paused. The retired key may already be revoked.
        const configuredEndpoints = new Set(
          classified.flatMap((item) => (item.loopback ? [item.loopback.endpoint] : [])),
        );
        const enabledEndpoints = new Set(
          classified.flatMap((item) =>
            item.config.enabled && item.loopback ? [item.loopback.endpoint] : [],
          ),
        );
        const markers = ownersPath && !devServerBlocked ? readOwnersFile(ownersPath) : undefined;

        // If a previously managed source was repointed to a different endpoint, queue the old endpoint for cleanup.
        for (const item of classified) {
          const prevManaged = managedSources.get(item.sourceId);
          if (prevManaged && item.loopback?.endpoint !== prevManaged.endpoint) {
            if (!configuredEndpoints.has(prevManaged.endpoint)) {
              pendingCleanups.set(prevManaged.endpoint, {
                sourceId: item.sourceId,
                ...prevManaged,
              });
            }
            managedSources.delete(item.sourceId);
            clearKeptForSource(item.sourceId, prevManaged.endpoint);
          }
          // Cleanup can outlive a replaced settings entry. Retain its latest same-endpoint key.
          if (
            item.loopback &&
            item.reason !== "duplicate" &&
            (item.config.enabled || !enabledEndpoints.has(item.loopback.endpoint)) &&
            (managedSources.has(item.sourceId) ||
              needsHubCleanup(markers?.get(item.loopback.endpoint)))
          ) {
            managedSources.set(item.sourceId, { config: item.config, ...item.loopback });
          }
        }

        for (const item of classified) {
          activeSourceIds.add(item.sourceId);
          if (targetSourceId && item.sourceId !== targetSourceId) continue;
          if (item.loopback && deferred.has(normalizedUsageHubUrl(item.config.url))) {
            keepOwners.add(item.loopback.endpoint);
            const previous = nextStatuses.get(item.sourceId);
            nextStatuses.set(item.sourceId, {
              sourceId: item.sourceId,
              label: item.label,
              url: item.config.url,
              eligible: item.eligible,
              ...(item.reason ? { reason: item.reason } : {}),
              lastError: "Could not verify the replacement hub. Routing will retry.",
              warnings: [],
              accounts: previous?.url === item.config.url ? previous.accounts : [],
            });
            continue;
          }
          if (!item.eligible) {
            let cleanupError: string | undefined;
            if ((item.reason === "paused" || item.reason === "policy-disabled") && item.loopback) {
              // Leave unclaimed hubs alone. Paused claims keep the legacy script retired.
              if (isClaimedByMtalk(item.sourceId, item.loopback.endpoint)) {
                const cleanup = yield* releaseKeepsOnHub(item.sourceId, item.config, canWrite);
                keepOwners.add(item.loopback.endpoint);
                if (cleanup.ok) {
                  updateOwnerMarker(
                    { sourceId: item.sourceId, url: item.config.url, paused: true },
                    nowIso,
                  );
                  managedSources.delete(item.sourceId);
                } else {
                  cleanupError = cleanup.error;
                }
              }
            } else if (item.reason === "disabled") {
              const candidateLoopback = item.loopback;
              if (candidateLoopback && enabledEndpoints.has(candidateLoopback.endpoint)) {
                // Another active source routes this same endpoint; never strip its keeps.
                managedSources.delete(item.sourceId);
                clearKeptForSource(item.sourceId, hubEndpointOf(item.config.url));
              } else if (
                !devServerBlocked &&
                candidateLoopback &&
                isClaimedByMtalk(item.sourceId, candidateLoopback.endpoint)
              ) {
                const owned = yield* isOwnedLoopbackPort(
                  candidateLoopback.port,
                  candidateLoopback.host,
                );
                if (owned) {
                  const cleanup = yield* releaseKeepsOnHub(item.sourceId, item.config, canWrite);
                  if (cleanup.ok) {
                    managedSources.delete(item.sourceId);
                    clearKeptForSource(item.sourceId, hubEndpointOf(item.config.url));
                  } else {
                    keepOwners.add(candidateLoopback.endpoint);
                    cleanupError = cleanup.error;
                  }
                } else {
                  keepOwners.add(candidateLoopback.endpoint);
                }
              }
            } else if (item.reason === "ownership-unverified" && item.loopback) {
              // Keep existing marker during transient hub restarts / lsof hiccups so legacy script doesn't race.
              if (isClaimedByMtalk(item.sourceId, item.loopback.endpoint)) {
                keepOwners.add(item.loopback.endpoint);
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
          pendingCleanups.delete(item.loopback!.endpoint);
          keepOwners.add(item.loopback!.endpoint);
          const previous = nextStatuses.get(item.sourceId);
          const status = yield* routeSingleHub({
            canWrite,
            sourceId: item.sourceId,
            config: item.config,
            label: item.label,
            port: item.loopback!.port,
            host: item.loopback!.host,
            endpoint: item.loopback!.endpoint,
            policy: resolved.policy,
            nowMs,
            nowIso,
            previousStatus: previous?.url === item.config.url ? previous : undefined,
          });
          nextStatuses.set(item.sourceId, status);
        }

        if (!targetSourceId) {
          // Move any previously managed hub source removed from settings into pendingCleanups until release succeeds.
          for (const [removedId, prev] of managedSources) {
            if (activeSourceIds.has(removedId)) continue;
            if (!configuredEndpoints.has(prev.endpoint)) {
              pendingCleanups.set(prev.endpoint, { sourceId: removedId, ...prev });
            } else {
              clearKeptForSource(removedId, hubEndpointOf(prev.config.url));
            }
            managedSources.delete(removedId);
          }
          for (const [endpoint, pending] of pendingCleanups) {
            if (configuredEndpoints.has(endpoint)) {
              pendingCleanups.delete(endpoint);
              clearKeptForSource(pending.sourceId, hubEndpointOf(pending.config.url));
              continue;
            }
            if (devServerBlocked) {
              pendingCleanups.delete(endpoint);
              continue;
            }
            if (deferred.has(normalizedUsageHubUrl(endpoint))) {
              keepOwners.add(endpoint);
              continue;
            }
            const owned = yield* isOwnedLoopbackPort(pending.port, pending.host);
            if (!owned) {
              keepOwners.add(endpoint);
              continue;
            }
            const cleanup = yield* releaseKeepsOnHub(pending.sourceId, pending.config, canWrite, {
              skipLocalState: true,
            });
            if (cleanup.ok) {
              pendingCleanups.delete(endpoint);
              clearKeptForSource(pending.sourceId, hubEndpointOf(pending.config.url));
            } else {
              keepOwners.add(endpoint);
              if (cleanup.error)
                yield* Effect.logWarning("hub routing cleanup deferred after hub error", {
                  sourceId: pending.sourceId,
                  port: pending.port,
                  error: cleanup.error,
                });
            }
          }
          for (const key of nextStatuses.keys()) {
            if (!activeSourceIds.has(key)) nextStatuses.delete(key);
          }
          for (const endpoint of authorizedKeys.keys()) {
            if (!configuredEndpoints.has(endpoint) && !pendingCleanups.has(endpoint))
              authorizedKeys.delete(endpoint);
          }
          pruneRemovedOwnerMarkers(keepOwners, nowIso);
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
        const canWrite = guardForPass(resolved);
        if (!resolved.policy.enabled || resolved.paused || !resolved.policy.fableReserve) {
          if (!targetOrigin) lastQuickAtMs = nowMs;
          return false;
        }
        const targetNormalized = targetOrigin ? normalizedUsageHubUrl(targetOrigin) : undefined;
        const sources = resolved.settings?.usageLimitSources ?? {};
        const classified = yield* classifySources(sources, true, false);
        let releasedAny = false;

        for (const item of classified) {
          if (!item.eligible || !item.loopback) continue;
          if (targetOrigin && normalizedUsageHubUrl(item.config.url) !== targetNormalized) continue;
          const managementKey = yield* routingKey(item.sourceId, item.config);
          if (!managementKey) continue;
          const hub: CliproxyHub = { url: item.config.url, managementKey };
          const filesResult = yield* options.api.authFiles(hub).pipe(Effect.result);
          if (filesResult._tag === "Failure") continue;

          const owner = exclusionOwner(
            item.sourceId,
            item.config.url,
            filesResult.success,
            DateTime.formatIso(now),
          );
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
              ...fileAvailability(file),
              excludedModels: owner.excluded.get(file.id),
              ownedExclusions: owner.owns(file.id),
            }));

          yield* clearUnownedBadges(item.sourceId, item.loopback.endpoint, owner);
          const toRelease = planHubQuickUnkeep(claudeAccounts, nowMs, resolved.policy.rules);
          if (toRelease.length === 0) continue;

          const releasedIds = new Set<string>();
          yield* options.lock.withPermits(1)(
            Effect.gen(function* () {
              for (const entry of toRelease) {
                if (!(yield* recheckExclusion(hub, item.sourceId, owner, entry.id))) continue;
                if (!(yield* canWrite(item.config, hub))) break;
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
                const endpoint = hubEndpointOf(item.config.url)!;
                const kept = keptForSource(item.sourceId, endpoint);
                if (kept) {
                  const remaining = new Set(kept);
                  for (const id of releasedIds) remaining.delete(id);
                  setKeptForSource(item.sourceId, endpoint, remaining);
                }
                const patch = new Map(
                  [...releasedIds].map((id) => [id, { keptForFable: false }] as const),
                );
                yield* options
                  .patchLocalStates(item.sourceId, patch, endpoint)
                  .pipe(Effect.ignoreCause({ log: true }));
                yield* clearKeptInStatuses(item.sourceId, endpoint, releasedIds);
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
      const previous = cached.get(item.sourceId);
      const existing = previous?.url === item.config.url ? previous : undefined;
      if (existing && existing.eligible === item.eligible && existing.reason === item.reason) {
        return { ...existing, label: item.label };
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
          Effect.tapError((cause) =>
            Effect.logError("Could not save local routing policy", { cause }),
          ),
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

  const annotateHubStates = Effect.fn("HubRouting.annotateHubStates")(
    (sourceId: UsageLimitSourceId, states: ReadonlyArray<UsageHubAccountState>, url: string) =>
      Effect.sync(() => {
        const kept = keptForSource(sourceId, hubEndpointOf(url));
        if (!kept) return states;
        return states.map((state) =>
          kept.has(state.id) ? { ...state, keptForFable: true } : state,
        );
      }),
  );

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
