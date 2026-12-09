import {
  decodeUsageHostChoice,
  type UsageHostChoice,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import type { LimitPresentations } from "../../usageLimits.ts";

/** Readings older than this show as stale, and a host this far behind another Mac stops hiding it. */
export const STALE_READING_MS = 15 * 60_000;

type Presentation = LimitPresentations extends ReadonlyMap<EnvironmentId, infer P> ? P : never;

const isConnected = (presentation: Presentation) =>
  !presentation.connection || presentation.connection.phase === "connected";

const readableHubSources = (presentation: Presentation | null | undefined) =>
  presentation?.serverConfig?.usageLimitSources?.filter(
    (source) =>
      source.kind === "cliproxy" &&
      source.accounts.some(
        (account) => !account.usageLimits.unavailable && account.usageLimits.windows?.length,
      ),
  ) ?? [];

const newestHubRead = (presentation: Presentation | null | undefined) =>
  Math.max(
    Number.NEGATIVE_INFINITY,
    ...readableHubSources(presentation).map((source) => Date.parse(source.checkedAt)),
  );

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

export function selectUsageHost(
  presentations: LimitPresentations,
  manualEnvironmentOverride = false,
): {
  presentations: LimitPresentations;
  choice: UsageHostChoice | null;
  reason: "unreachable" | "unreadable" | "stale" | null;
} {
  const choice = manualEnvironmentOverride ? null : latestUsageHost(presentations);
  if (!choice?.environmentId && !manualEnvironmentOverride)
    return { presentations, choice, reason: null };
  const host = choice?.environmentId ? presentations.get(choice.environmentId) : null;
  const nothingConnected = ![...presentations.values()].some(isConnected);
  const reachable = nothingConnected || (host && isConnected(host));
  const readable = reachable && readableHubSources(host).length > 0;
  // A locked or sleeping host stops reading; another Mac's newer reading must not stay hidden.
  const stale =
    readable &&
    [...presentations].some(
      ([id, presentation]) =>
        id !== choice?.environmentId &&
        isConnected(presentation) &&
        newestHubRead(presentation) - newestHubRead(host) > STALE_READING_MS,
    );
  const reason = !choice?.environmentId
    ? null
    : !reachable
      ? ("unreachable" as const)
      : !readable
        ? ("unreadable" as const)
        : stale
          ? ("stale" as const)
          : null;
  const selected = new Map(
    [...presentations].map(
      ([id, presentation]) =>
        [
          id,
          {
            ...presentation,
            serverConfig:
              presentation.serverConfig === null
                ? null
                : {
                    ...presentation.serverConfig,
                    // The returned view is already selected, including explicit environment overrides.
                    mtalkUsageHost: undefined,
                    usageLimitSources: presentation.serverConfig.usageLimitSources?.flatMap(
                      (source) => {
                        if (
                          source.kind === "http" ||
                          !choice?.environmentId ||
                          ((nothingConnected || isConnected(presentation)) &&
                            (reason !== null || id === choice.environmentId))
                        )
                          return [source];
                        // Keep the switch marker so private Antigravity readings stay hidden.
                        return source.kind === "agy"
                          ? [{ ...source, ownAgyUsage: undefined, error: undefined }]
                          : [];
                      },
                    ),
                  },
          },
        ] as const,
    ),
  );
  return { presentations: selected, choice, reason };
}
