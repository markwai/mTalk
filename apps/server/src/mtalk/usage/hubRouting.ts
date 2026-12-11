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
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  isNotFableExclusions,
  planHubQuickUnkeep,
  planHubReleaseAllKeeps,
  planHubRouting,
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
        readonly updatedAt: string;
      }
    >
  >;
}

function defaultStateDir(): string {
  return NodePath.resolve(NodeOS.homedir(), ".mtalk", "userdata");
}

function isDevIsolatedStateDir(stateDir: string | undefined): boolean {
  if (!stateDir) return false;
  if (process.env.MTALK_HUB_ROUTING_ALLOW_DEV === "1") return false;
  return NodePath.resolve(stateDir) !== defaultStateDir();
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
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const path = parsed.pathname.replace(/(\/management\.html)?\/*$/i, "");
  return {
    endpoint: `${parsed.protocol}//127.0.0.1:${port}${path}`,
    origin: parsed.origin,
    host: parsed.hostname.toLowerCase(),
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

function extractLiveWeeklyAndFable(reading: UsageLimitSourceAccount | undefined): {
  readonly weekly: HubRoutingWeeklyWindow | null;
  readonly fableUsedFraction: number | null;
} {
  if (!reading || reading.usageLimits.unavailable) {
    return { weekly: null, fableUsedFraction: null };
  }
  const windows = reading.usageLimits.windows;
  const generalWeekly = windows.find(
    (window) => window.kind === "weekly" && !window.id.startsWith("model:"),
  );
  const resetMs = generalWeekly?.resetsAt ? Date.parse(generalWeekly.resetsAt) : NaN;
  const weekly =
    generalWeekly && Number.isFinite(resetMs)
      ? { resetMs, usedFraction: generalWeekly.usedPercent / 100 }
      : null;

  const fableWindow = windows.find(
    (window) =>
      window.kind === "weekly" &&
      (window.id.toLowerCase() === "model:fable" || window.label.toLowerCase().includes("fable")),
  );
  const fableUsedFraction = fableWindow ? fableWindow.usedPercent / 100 : null;
  return { weekly, fableUsedFraction };
}

function accountReadingNeedsRefresh(
  reading: UsageLimitSourceAccount | undefined,
  nowMs: number,
): boolean {
  if (!reading || reading.usageLimits.unavailable) return true;
  const checkedAtMs = Date.parse(reading.usageLimits.checkedAt);
  if (!Number.isFinite(checkedAtMs) || nowMs - checkedAtMs >= FRESH_READING_MAX_AGE_MS) {
    return true;
  }
  const generalWeekly = reading.usageLimits.windows.find(
    (window) => window.kind === "weekly" && !window.id.startsWith("model:"),
  );
  if (generalWeekly?.resetsAt) {
    const resetMs = Date.parse(generalWeekly.resetsAt);
    if (Number.isFinite(resetMs) && resetMs <= nowMs) return true;
  }
  return false;
}

function readOwnersFile(filePath: string): HubRoutingOwnersFile {
  try {
    if (!NodeFS.existsSync(filePath)) {
      return { version: 1, updatedAt: new Date(0).toISOString(), hubs: {} };
    }
    const raw = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as Partial<HubRoutingOwnersFile>;
    if (raw.version === 1 && raw.hubs && typeof raw.hubs === "object" && !Array.isArray(raw.hubs)) {
      return {
        version: 1,
        updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date(0).toISOString(),
        hubs: raw.hubs,
      };
    }
  } catch {
    // Recreate cleanly on next successful write.
  }
  return { version: 1, updatedAt: new Date(0).toISOString(), hubs: {} };
}

function writeOwnersFile(filePath: string, data: HubRoutingOwnersFile): void {
  try {
    NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    NodeFS.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    NodeFS.renameSync(tmp, filePath);
  } catch {
    // Non-fatal: routing still succeeded on the hub.
  }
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
  ) => Effect.Effect<void>;
  readonly changed: (id: UsageLimitSourceId, config: UsageLimitSourceConfig) => Effect.Effect<void>;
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
  const devServerBlocked = options.allowInDev === true ? false : isDevIsolatedStateDir(stateDir);
  const ownersPath =
    options.ownersFilePath ??
    (stateDir
      ? NodePath.join(stateDir, OWNERS_FILENAME)
      : NodePath.join(defaultStateDir(), OWNERS_FILENAME));

  const passLock = yield* Semaphore.make(1);
  const hubStatusesRef = yield* Ref.make<ReadonlyMap<UsageLimitSourceId, HubRoutingSourceStatus>>(
    new Map(),
  );
  const keptMapRef = yield* Ref.make<ReadonlyMap<string, ReadonlySet<string>>>(new Map());

  let lastFullAtMs = Number.NEGATIVE_INFINITY;
  let lastQuickAtMs = Number.NEGATIVE_INFINITY;

  const resolvePolicyState = Effect.fn("HubRouting.resolvePolicyState")(function* () {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.orElseSucceed((): ServerSettings | null => null),
    );
    const paused = settings?.mtalkHubRoutingPaused === true;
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
      return {
        settings,
        paused,
        fleetConnected: true,
        writable: fleetReport.writable,
        source: (fleetReport.policy ? "fleet" : "default") as "fleet" | "local" | "default",
        policy: fleetReport.policy ?? DEFAULT_HUB_ROUTING_POLICY,
      };
    }
    const localPolicy = settings?.mtalkHubRoutingLocalPolicy ?? null;
    return {
      settings,
      paused,
      fleetConnected: false,
      writable: true,
      source: (localPolicy ? "local" : "default") as "fleet" | "local" | "default",
      policy: localPolicy ?? DEFAULT_HUB_ROUTING_POLICY,
    };
  });

  const updateOwnerMarker = (
    port: number,
    entry: { readonly sourceId: string; readonly url: string; readonly paused: boolean } | null,
    nowIso: string,
  ) => {
    if (devServerBlocked) return;
    const current = readOwnersFile(ownersPath);
    const hubs = { ...current.hubs };
    const key = String(port);
    if (entry === null) {
      delete hubs[key];
    } else {
      hubs[key] = { ...entry, updatedAt: nowIso };
    }
    writeOwnersFile(ownersPath, { version: 1, updatedAt: nowIso, hubs });
  };

  const pruneRemovedOwnerMarkers = (activePorts: ReadonlySet<string>, nowIso: string) => {
    if (devServerBlocked) return;
    const current = readOwnersFile(ownersPath);
    let dirty = false;
    const hubs: Record<string, HubRoutingOwnersFile["hubs"][string]> = {};
    for (const [port, entry] of Object.entries(current.hubs)) {
      if (activePorts.has(port)) {
        hubs[port] = entry;
      } else {
        dirty = true;
      }
    }
    if (dirty) {
      writeOwnersFile(ownersPath, { version: 1, updatedAt: nowIso, hubs });
    }
  };

  const setKeptForSource = (sourceId: UsageLimitSourceId, ids: ReadonlySet<string>) =>
    Ref.update(keptMapRef, (prev) => {
      const next = new Map(prev);
      if (ids.size === 0) next.delete(sourceId);
      else next.set(sourceId, ids);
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
      if (!config.enabled) {
        results.push({ sourceId, config, label, eligible: false, reason: "disabled" });
        continue;
      }
      const loopback = normalizedLoopbackEndpoint(config.url);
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
      const includeIpv6 = loopback.host === "localhost" || loopback.host === "::1";
      const owners = yield* ownership.owners(loopback.port, { includeIpv6 });
      const ownedByUser =
        currentUid !== undefined &&
        owners !== undefined &&
        owners.length > 0 &&
        owners.every((owner) => owner === currentUid);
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
  ) {
    const managementKey = yield* options.readManagementKey(config);
    if (!managementKey) return;
    const hub: CliproxyHub = { url: config.url, managementKey };
    const files = yield* options.api
      .authFiles(hub)
      .pipe(Effect.orElseSucceed(() => [] as AuthFile[]));
    const claudeAccounts: HubRoutingInputAccount[] = files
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
    const toRelease = planHubReleaseAllKeeps(claudeAccounts);
    if (toRelease.length === 0) {
      yield* setKeptForSource(sourceId, new Set());
      return;
    }
    yield* options.lock.withPermits(1)(
      Effect.gen(function* () {
        for (const entry of toRelease) {
          yield* options.api
            .setAccountFields(hub, entry.name, { excluded_models: null })
            .pipe(Effect.ignoreCause({ log: true }));
        }
        yield* setKeptForSource(sourceId, new Set());
        yield* options.changed(sourceId, config).pipe(Effect.ignoreCause({ log: true }));
      }),
    );
  });

  const routeSingleHub = Effect.fn("HubRouting.routeSingleHub")(function* (input: {
    readonly sourceId: UsageLimitSourceId;
    readonly config: UsageLimitSourceConfig;
    readonly label: string;
    readonly port: number;
    readonly policy: HubRoutingPolicy;
    readonly nowMs: number;
    readonly nowIso: string;
  }): Effect.fn.Return<HubRoutingSourceStatus> {
    const managementKey = yield* options.readManagementKey(input.config);
    if (!managementKey) {
      return {
        sourceId: input.sourceId,
        label: input.label,
        url: input.config.url,
        eligible: true,
        lastError: "No management key configured.",
        warnings: [],
        accounts: [],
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
        lastError: filesResult.failure.detail,
        warnings: [],
        accounts: [],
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

    // Reuse cached snapshot readings only when every configurable account has a fresh checkedAt.
    const snapshots = yield* options.getSnapshots;
    const currentSnapshot = snapshots.find((snapshot) => snapshot.id === input.sourceId);
    const snapshotAccounts = new Map(
      (currentSnapshot?.accounts ?? []).map((account) => [account.id, account]),
    );
    const needsLiveRead = configurable.some((file) =>
      accountReadingNeedsRefresh(snapshotAccounts.get(file.id), input.nowMs),
    );

    let liveAccounts = snapshotAccounts;
    if (needsLiveRead && configurable.length > 0) {
      const readResult = yield* options.api.readAccounts(hub).pipe(Effect.result);
      if (readResult._tag === "Success") {
        liveAccounts = new Map(readResult.success.accounts.map((account) => [account.id, account]));
        yield* options
          .publishSourceSnapshot(input.sourceId, input.config, readResult.success)
          .pipe(Effect.ignoreCause({ log: true }));
      }
    }

    const plannerInputs: HubRoutingInputAccount[] = configurable.map((file) => {
      const reading = liveAccounts.get(file.id);
      const { weekly: liveWeekly, fableUsedFraction } = extractLiveWeeklyAndFable(reading);
      const fallbackWeekly = liveWeekly ?? extractWeeklyFromAuthFile(file);
      const workspaceId = file.id_token?.chatgpt_account_id?.trim() || undefined;
      return {
        id: file.id,
        name: file.name ?? file.id,
        provider: file.provider,
        email: file.email,
        workspaceId,
        tag: workspaceId?.slice(0, 8),
        currentPriority: numericField(file.priority),
        disabled: file.disabled ?? false,
        unavailable: file.unavailable === true,
        cooldowns: parseCooldowns(file.cooldowns),
        weekly: fallbackWeekly,
        fableUsedFraction,
        excludedModels: file.provider === "claude" ? readLocalExcludedModels(file.path) : undefined,
      };
    });

    const plan = planHubRouting({
      accounts: plannerInputs,
      unrouted,
      policy: input.policy,
      nowMs: input.nowMs,
    });

    let writeError: string | undefined;
    if (plan.writes.length > 0) {
      yield* options.lock.withPermits(1)(
        Effect.gen(function* () {
          for (const write of plan.writes) {
            const res = yield* options.api
              .setAccountFields(hub, write.name, {
                ...(write.priority !== undefined ? { priority: write.priority } : {}),
                ...(write.excludedModels !== undefined
                  ? { excluded_models: write.excludedModels }
                  : {}),
              })
              .pipe(Effect.result);
            if (res._tag === "Failure") {
              writeError = res.failure.detail;
            }
          }
          const keptIds = new Set(
            plan.accounts.filter((entry) => entry.keptForFable).map((entry) => entry.id),
          );
          yield* setKeptForSource(input.sourceId, keptIds);
          yield* options
            .changed(input.sourceId, input.config)
            .pipe(Effect.ignoreCause({ log: true }));
        }),
      );
    } else {
      const keptIds = new Set(
        plan.accounts.filter((entry) => entry.keptForFable).map((entry) => entry.id),
      );
      yield* setKeptForSource(input.sourceId, keptIds);
    }

    if (!writeError) {
      updateOwnerMarker(
        input.port,
        { sourceId: input.sourceId, url: input.config.url, paused: false },
        input.nowIso,
      );
    }

    return {
      sourceId: input.sourceId,
      label: input.label,
      url: input.config.url,
      eligible: true,
      lastRunAt: input.nowIso,
      appliedPolicySavedAt: input.policy.savedAt,
      ...(writeError ? { lastError: writeError } : {}),
      warnings: [...plan.warnings],
      accounts: [...plan.accounts] as HubRoutingAccountStatus[],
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
        const sources = resolved.settings?.usageLimitSources ?? {};
        const classified = yield* classifySources(
          sources,
          resolved.policy.enabled,
          resolved.paused,
        );

        const nextStatuses = new Map(yield* Ref.get(hubStatusesRef));
        const activePorts = new Set<string>();
        const activeSourceIds = new Set<UsageLimitSourceId>();

        for (const item of classified) {
          activeSourceIds.add(item.sourceId);
          if (targetSourceId && item.sourceId !== targetSourceId) {
            if (item.loopback && item.eligible) activePorts.add(String(item.loopback.port));
            continue;
          }
          if (!item.eligible) {
            if (item.reason === "paused" && item.loopback) {
              activePorts.add(String(item.loopback.port));
              yield* releaseKeepsOnHub(item.sourceId, item.config);
              updateOwnerMarker(
                item.loopback.port,
                { sourceId: item.sourceId, url: item.config.url, paused: true },
                nowIso,
              );
            } else if (item.reason === "policy-disabled" && item.loopback) {
              yield* releaseKeepsOnHub(item.sourceId, item.config);
            } else if (item.reason === "disabled") {
              yield* setKeptForSource(item.sourceId, new Set());
            }
            nextStatuses.set(item.sourceId, {
              sourceId: item.sourceId,
              label: item.label,
              url: item.config.url,
              eligible: false,
              ...(item.reason ? { reason: item.reason } : {}),
              warnings: [],
              accounts: [],
            });
            continue;
          }
          activePorts.add(String(item.loopback!.port));
          const status = yield* routeSingleHub({
            sourceId: item.sourceId,
            config: item.config,
            label: item.label,
            port: item.loopback!.port,
            policy: resolved.policy,
            nowMs,
            nowIso,
          });
          nextStatuses.set(item.sourceId, status);
        }

        if (!targetSourceId) {
          for (const key of nextStatuses.keys()) {
            if (!activeSourceIds.has(key)) nextStatuses.delete(key);
          }
          pruneRemovedOwnerMarkers(activePorts, nowIso);
          lastFullAtMs = nowMs;
          lastQuickAtMs = nowMs;
        }
        yield* Ref.set(hubStatusesRef, nextStatuses);
      }),
    );
  });

  const runQuickUnkeep = Effect.fn("HubRouting.runQuickUnkeep")(function* (targetOrigin?: string) {
    return yield* passLock.withPermits(1)(
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const resolved = yield* resolvePolicyState();
        if (!resolved.policy.enabled || resolved.paused || !resolved.policy.fableReserve) {
          if (!targetOrigin) lastQuickAtMs = nowMs;
          return false;
        }
        const sources = resolved.settings?.usageLimitSources ?? {};
        const classified = yield* classifySources(sources, true, false);
        let releasedAny = false;

        for (const item of classified) {
          if (!item.eligible || !item.loopback) continue;
          if (targetOrigin && item.loopback.origin !== targetOrigin) continue;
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

          const toRelease = planHubQuickUnkeep(claudeAccounts, nowMs);
          if (toRelease.length === 0) continue;

          yield* options.lock.withPermits(1)(
            Effect.gen(function* () {
              const releasedIds = new Set<string>();
              for (const entry of toRelease) {
                const res = yield* options.api
                  .setAccountFields(hub, entry.name, { excluded_models: null })
                  .pipe(Effect.result);
                if (res._tag === "Success") {
                  releasedIds.add(entry.id);
                  releasedAny = true;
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
                yield* options
                  .changed(item.sourceId, item.config)
                  .pipe(Effect.ignoreCause({ log: true }));
              }
            }),
          );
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
    const resolved = yield* resolvePolicyState();
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const nextPolicy: HubRoutingPolicy = {
      version: 1,
      enabled: input.enabled,
      tiers: {
        claude: [...input.tiers.claude],
        codex: [...input.tiers.codex],
      },
      fableReserve: input.fableReserve,
      savedAt: nowIso,
    };

    if (resolved.fleetConnected && Option.isSome(fleetProfile)) {
      yield* fleetProfile.value
        .saveHubRoutingPolicy(nextPolicy)
        .pipe(Effect.mapError((error) => new HubRoutingError({ message: error.message })));
    } else {
      yield* settingsService
        .updateSettings({ mtalkHubRoutingLocalPolicy: nextPolicy })
        .pipe(
          Effect.mapError(
            () => new HubRoutingError({ message: "Could not save local routing policy." }),
          ),
        );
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

    // Synced fleet hub-routing.json change: apply immediately on every Mac.
    if (Option.isSome(fleetProfile)) {
      let lastSyncedSavedAt: string | null = null;
      yield* fleetProfile.value.hubRoutingChanges.pipe(
        Stream.runForEach((report) =>
          Effect.gen(function* () {
            const savedAt = report.policy?.savedAt ?? null;
            if (savedAt === lastSyncedSavedAt) return;
            lastSyncedSavedAt = savedAt;
            if (savedAt !== null) {
              yield* runFullPass();
            }
          }).pipe(Effect.ignoreCause({ log: true })),
        ),
        Effect.forkScoped,
      );
    }

    // Settings change (pause toggle, local policy, or source enabled/removed): apply/clean up immediately.
    const settingsChanges = yield* settingsService.subscribeChanges;
    let prevSignature = "";
    yield* settingsChanges.pipe(
      Stream.map((settings) =>
        JSON.stringify({
          paused: settings.mtalkHubRoutingPaused,
          local: settings.mtalkHubRoutingLocalPolicy?.savedAt ?? null,
          sources: Object.entries(settings.usageLimitSources)
            .filter(([, value]) => value.kind === "cliproxy")
            .map(([id, value]) => [id, value.enabled, value.url]),
        }),
      ),
      Stream.runForEach((signature) =>
        Effect.gen(function* () {
          if (signature === prevSignature) return;
          prevSignature = signature;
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
