import {
  decodeUsageHostChoice,
  decodeFleetUsageSnapshot,
  type UsageHostChoice,
  type FleetUsageSnapshot,
  type EnvironmentId,
  type ServerProvider,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import type { LimitPresentations } from "../../usageLimits.ts";
import { normalizedUsageHubUrl } from "./sources.ts";

/** Readings older than this show as stale. */
export const STALE_READING_MS = 15 * 60_000;

export function latestUsageHost(
  presentations: ReadonlyMap<
    EnvironmentId,
    {
      readonly connection?: { readonly phase: string };
      readonly serverConfig: { readonly mtalkUsageHost?: unknown } | null;
    }
  >,
): UsageHostChoice | null {
  return latestHostChoice(presentations, "mtalkUsageHost");
}

/** The newest fleet-wide host choice (usage or search) any connected Mac has reported. */
export function latestHostChoice<K extends "mtalkUsageHost" | "mtalkSearchHost">(
  presentations: ReadonlyMap<
    EnvironmentId,
    { readonly serverConfig: { readonly [key in K]?: unknown } | null }
  >,
  key: K,
): UsageHostChoice | null {
  let latest: UsageHostChoice | null = null;
  for (const presentation of presentations.values()) {
    const choice = Option.getOrNull(decodeUsageHostChoice(presentation.serverConfig?.[key]));
    if (
      choice &&
      (!latest ||
        Date.parse(choice.savedAt) > Date.parse(latest.savedAt) ||
        (choice.savedAt === latest.savedAt && JSON.stringify(choice) > JSON.stringify(latest)))
    )
      latest = choice;
  }
  return latest;
}

const decodedSnapshots = new WeakMap<object, FleetUsageSnapshot | null>();
function cachedSnapshot(value: unknown): FleetUsageSnapshot | null {
  if (typeof value !== "object" || value === null) return null;
  if (decodedSnapshots.has(value)) return decodedSnapshots.get(value)!;
  const snapshot = Option.getOrNull(decodeFleetUsageSnapshot(value));
  decodedSnapshots.set(value, snapshot);
  return snapshot;
}

/** Add the newest host snapshot without hiding a fresher direct reading. */
export function selectUsageHost(
  presentations: LimitPresentations,
  manualEnvironmentOverride = false,
): {
  presentations: LimitPresentations;
  choice: UsageHostChoice | null;
  reason: "unreachable" | "stale" | null;
} {
  const choice = manualEnvironmentOverride ? null : latestUsageHost(presentations);
  const connected = [...presentations.values()].some((p) => p.connection?.phase === "connected");
  const snapshots = manualEnvironmentOverride
    ? []
    : [...presentations]
        .flatMap(([id, p]) => {
          if (connected && p.connection?.phase !== "connected") return [];
          const snapshot = cachedSnapshot(p.serverConfig?.mtalkFleetUsage);
          return snapshot?.gatheredAt ? [{ id, snapshot }] : [];
        })
        .sort((a, b) => Date.parse(b.snapshot.gatheredAt!) - Date.parse(a.snapshot.gatheredAt!));
  const snapshot = snapshots[0]?.snapshot;
  const selected = new Map<
    EnvironmentId,
    LimitPresentations extends ReadonlyMap<EnvironmentId, infer P> ? P : never
  >(
    [...presentations].map(([id, p]) => [
      id,
      {
        ...p,
        serverConfig: p.serverConfig
          ? { ...p.serverConfig, mtalkUsageHost: undefined, mtalkFleetUsage: undefined }
          : null,
      },
    ]),
  );
  for (const machine of snapshot?.machines ?? []) {
    const direct = selected.get(machine.environmentId);
    const directConfig = direct?.serverConfig;
    const providers = new Map<ProviderInstanceId, ServerProvider>(
      machine.providers.map((p) => [
        p.instanceId,
        { ...p, models: [], slashCommands: [], skills: [], version: null },
      ]),
    );
    for (const provider of directConfig?.providers ?? []) {
      const remote = providers.get(provider.instanceId);
      const fresher =
        !remote ||
        Date.parse(provider.usageLimits?.checkedAt ?? provider.checkedAt) >=
          Date.parse(remote.usageLimits?.checkedAt ?? remote.checkedAt);
      providers.set(
        provider.instanceId,
        fresher ? provider : { ...provider, usageLimits: remote.usageLimits },
      );
    }
    // A fleet snapshot can outlive a source that was disabled or removed on a connected Mac.
    const live = direct?.connection?.phase === "connected" && directConfig != null;
    const gathered = new Map(machine.sources.map((source) => [source.id, source]));
    const sources = new Map(live ? [] : gathered);
    // Settings arrive before the first readings. Only bridge that gap for a known endpoint.
    if (live && !directConfig.usageLimitSources && directConfig.settings) {
      const settings = directConfig.settings;
      for (const [id, source] of gathered) {
        if (source.kind === "agy") {
          if (settings.mtalkUsageOwnAgySignIn) sources.set(id, source);
          continue;
        }
        const config = settings.usageLimitSources[id];
        if (!config?.enabled || config.kind !== source.kind || !source.endpoint) continue;
        const matches =
          config.kind === "cliproxy"
            ? normalizedUsageHubUrl(config.url) === normalizedUsageHubUrl(source.endpoint)
            : !config.managementKey && !config.managementKeyFile && config.url === source.endpoint;
        if (matches) sources.set(id, source);
      }
    }
    for (const source of directConfig?.usageLimitSources ?? []) {
      const remote = gathered.get(source.id);
      if (!remote) {
        sources.set(source.id, source);
        continue;
      }
      const newer = Date.parse(source.checkedAt) >= Date.parse(remote.checkedAt) ? source : remote;
      if (
        source.kind !== remote.kind ||
        source.endpoint !== remote.endpoint ||
        (source.kind === "http" && !source.endpoint)
      ) {
        sources.set(source.id, live ? source : newer);
        continue;
      }
      const older = newer === source ? remote : source;
      sources.set(source.id, {
        ...newer,
        accounts: newer.accounts.map((account) => {
          const old = older.accounts.find((other) => other.id === account.id);
          return old &&
            Date.parse(old.usageLimits.checkedAt) > Date.parse(account.usageLimits.checkedAt)
            ? { ...account, usageLimits: old.usageLimits }
            : account;
        }),
      });
    }
    const serverConfig = {
      ...directConfig,
      providers: [...providers.values()],
      usageLimitSources: [...sources.values()],
    };
    if (direct?.connection?.phase === "connected") delete serverConfig.mtalkUsageReachability;
    else
      serverConfig.mtalkUsageReachability = {
        lastReachedAt: machine.lastReachedAt,
        unreachableSince: machine.unreachableSince,
      };
    selected.set(machine.environmentId, {
      ...direct,
      entry: direct?.entry ?? { target: { label: machine.label } },
      connection: direct?.connection ?? { phase: "disconnected" },
      serverConfig,
    });
  }
  const host = choice?.environmentId ? presentations.get(choice.environmentId) : undefined;
  const reason = !choice?.environmentId
    ? null
    : host?.connection?.phase !== "connected" && connected
      ? "unreachable"
      : !snapshot && host?.serverConfig?.mtalkUsageGathering
        ? "stale"
        : null;
  return { presentations: selected, choice, reason };
}
